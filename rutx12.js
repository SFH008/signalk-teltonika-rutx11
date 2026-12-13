const snmp = require('net-snmp');

const modemEntry = '1.3.6.1.4.1.48690.2.2.1';
const columns = {
  rssi: 12,
  registerNetworkDisplay: 13,
  connectionState: 15,
  connectionText: 16,
  'usage.tx': 25,
  'usage.rx': 26,
};

const roles = ['primary', 'secondary'];
const ltePrefix = 'networking.lte.';

function radioReadings(rssi) {
  const scaled = rssi === null ? null : Math.max(0, Math.min((rssi + 100) / 8, 5));
  return {
    rssi,
    bars: scaled === null ? null : Math.floor(scaled),
    radioQuality: scaled === null ? null : scaled / 5,
  };
}

function formatValue(varbind, field) {
  if (snmp.isVarbindError(varbind)) return null;
  const { type, value } = varbind;
  if (field.startsWith('usage.')) {
    if (type === snmp.ObjectType.Counter64) {
      // net-snmp returns Counter64 as an unsigned big-endian byte string.
      if (!Buffer.isBuffer(value) || value.length === 0 || value.length > 8) return null;
      const count = Number(BigInt(`0x${value.toString('hex')}`));
      return Number.isSafeInteger(count) ? count : null;
    }
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  const content = String(value ?? '').replace(/\0.*$/s, '').trim();
  if (field === 'rssi') {
    const match = content.match(/^(-\d+)\s*(?:dBm)?$/i);
    const rssi = match ? Number(match[1]) : null;
    return rssi !== null && rssi >= -150 && rssi < 0 ? rssi : null;
  }
  return content || null;
}

function readModem(session, index) {
  const fields = Object.keys(columns);
  const oids = fields.map((field) => `${modemEntry}.${columns[field]}.${index}`);
  return new Promise((resolve) => {
    session.get(oids, (err, varbinds) => {
      if (err) {
        resolve({ error: err.message, fields: {} });
        return;
      }
      const byOid = new Map(varbinds.map((varbind) => [varbind.oid, varbind]));
      const values = fields.map((field, i) => {
        const varbind = byOid.get(oids[i]);
        return [field, varbind ? formatValue(varbind, field) : null];
      });
      const available = values.some(([, value]) => value !== null);
      resolve({
        error: available ? null : `No SNMP telemetry for modem index ${index}`,
        fields: Object.fromEntries(values),
      });
    });
  });
}

async function readModems(ip, options = {}) {
  const { snmpUser, snmpAuthKey, snmpPrivKey } = options;
  const primaryIndex = options.snmpPrimaryIndex === 2 ? 2 : 1;
  let session;
  try {
    if (!snmpUser || !(snmpAuthKey?.length >= 8) || !(snmpPrivKey?.length >= 8)) {
      throw new Error('Set an SNMPv3 username and passphrases of at least 8 characters');
    }
    session = snmp.createV3Session(ip, {
      name: snmpUser,
      level: snmp.SecurityLevel.authPriv,
      authProtocol: snmp.AuthProtocols[options.snmpAuthProtocol ?? 'sha256'],
      authKey: snmpAuthKey,
      privProtocol: snmp.PrivProtocols.aes,
      privKey: snmpPrivKey,
    }, { port: options.snmpPort ?? 161, timeout: 2000, retries: 1 });
    // Handle socket errors even if no request is currently pending.
    let socketError;
    session.on('error', (err) => { socketError = err; });
    const primary = await readModem(session, primaryIndex);
    const secondary = await readModem(session, 3 - primaryIndex);
    if (primary.error && secondary.error && socketError) throw socketError;
    return { primary, secondary };
  } catch (err) {
    const failed = { error: err.message, fields: {} };
    return { primary: failed, secondary: failed };
  } finally {
    if (session) session.close();
  }
}

function modemDeltas(modems, preferredRole) {
  return roles.flatMap((role) => {
    const { fields } = modems[role];
    const values = {
      ...Object.fromEntries(Object.keys(columns).map((field) => [field, fields[field] ?? null])),
      ...radioReadings(fields.rssi ?? null),
    };
    const prefixes = [`${ltePrefix}modems.${role}.`];
    if (role === preferredRole) prefixes.push(ltePrefix);
    return prefixes.flatMap((prefix) => Object.entries(values).map(([field, value]) => ({
      path: `${prefix}${field}`,
      value,
    })));
  });
}

function modemMeta(meta) {
  const lte = meta.filter(({ path }) => path.startsWith(ltePrefix));
  const connectionState = {
    path: `${ltePrefix}connectionState`,
    value: { displayName: 'Mobile connection state', description: 'Data connection state from RutOS' },
  };
  lte.push(connectionState);
  return [
    connectionState,
    ...roles.flatMap((role) => {
      const label = role === 'primary' ? 'Primary' : 'Secondary';
      return lte.map(({ path, value }) => ({
        path: `${ltePrefix}modems.${role}.${path.slice(ltePrefix.length)}`,
        value: { ...value, displayName: `${label} modem ${value.displayName.toLowerCase()}` },
      }));
    }),
  ];
}

module.exports = {
  readModems,
  modemDeltas,
  modemMeta,
};
