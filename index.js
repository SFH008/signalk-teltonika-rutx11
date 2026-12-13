const modbus = require('modbus-stream');
const rutx12 = require('./rutx12');

function getData(address, quantity, options) {
  return new Promise((resolve, reject) => {
    modbus.tcp.connect(options.port, options.ip, {
      debug: null,
    }, (err, connection) => {
      if (err) {
        reject(err);
        return;
      }
      let finished = false;
      let readTimeout;
      function finish(readErr, res) {
        if (finished) return;
        finished = true;
        clearTimeout(readTimeout);
        connection.close();
        if (readErr) {
          reject(new Error(`readHoldingRegisters ${address}/${quantity}: ${readErr.message}`));
          return;
        }
        resolve(res.response.data);
      }

      readTimeout = setTimeout(() => finish(new Error('Timed out waiting for a response')), 10000);
      connection.once('error', finish);
      connection.once('close', () => finish(new Error('Connection closed before the response')));
      connection.readHoldingRegisters({
        address,
        quantity,
      }, finish);
    });
  });
}

function asciiValue(data) {
  return Buffer.concat(data).toString().replace(/\0.*$/g, '');
}

module.exports = function createPlugin(app) {
  const plugin = {};
  plugin.id = 'signalk-teltonika-rutx11';
  plugin.name = 'Teltonika Modem Modbus';
  plugin.description = 'Teltonika RUT router status via Modbus with RUTX12 dual-modem monitoring';

  let timeout = null;
  let generation = 0;
  plugin.start = function start(options) {
    plugin.stop();
    app.setPluginStatus('Initializing');
    plugin.setMeta(options);
    plugin.fetchStatus(options);
  };
  plugin.setMeta = function setMeta(options = {}) {
    const delta = {
      context: `vessels.${app.selfId}`,
      updates: [
        {
          meta: [
            {
              path: 'networking.modem.uptime',
              value: {
                displayName: 'Modem uptime',
                description: 'Time since the modem last rebooted',
                units: 's',
              },
            },
            {
              path: 'networking.modem.temperature',
              value: {
                displayName: 'Modem temperature',
                description: 'Internal temperature of the modem',
                units: 'K',
              },
            },
            {
              path: 'networking.lte.rssi',
              value: {
                displayName: 'Signal strength',
                description: 'Mobile network received signal strength',
                units: 'dBm',
              },
            },
            {
              path: 'networking.lte.bars',
              value: {
                displayName: 'Signal bars',
                description: 'Mobile network signal strength as bars, from 0 to 5',
              },
            },
            {
              path: 'networking.lte.radioQuality',
              value: {
                displayName: 'Radio quality',
                description: 'Mobile network signal quality, normalized from 0 to 1',
                units: 'ratio',
              },
            },
            {
              path: 'networking.lte.registerNetworkDisplay',
              value: {
                displayName: 'Network operator',
                description: 'Name of the registered mobile network operator',
              },
            },
            {
              path: 'networking.lte.connectionText',
              value: {
                displayName: 'Connection type',
                description: 'Mobile network technology in use, for example LTE',
              },
            },
            {
              path: 'networking.wan.ip',
              value: {
                displayName: 'WAN IP address',
                description: 'IP address of the router WAN interface',
              },
            },
            {
              path: 'networking.lte.usage.rx',
              value: {
                displayName: 'Data received',
                description: 'Mobile data received today on the active SIM',
                units: 'B',
              },
            },
            {
              path: 'networking.lte.usage.tx',
              value: {
                displayName: 'Data transmitted',
                description: 'Mobile data transmitted today on the active SIM',
                units: 'B',
              },
            },
            {
              path: 'navigation.gnss.satellites',
              value: {
                displayName: 'Satellites',
                description: 'Number of satellites used in the GNSS position fix',
              },
            },
            {
              path: 'navigation.gnss.horizontalDilution',
              value: {
                displayName: 'HDOP',
                description: 'Horizontal dilution of precision of the GNSS fix',
                units: 'ratio',
              },
            },
          ],
        },
      ],
    };
    if (options.RUTX12) {
      const { meta } = delta.updates[0];
      meta.push(...rutx12.modemMeta(meta));
    }
    app.handleMessage(plugin.id, delta);
  };
  plugin.fetchStatus = async function fetchStatus(options) {
    const currentGeneration = generation;
    const isCurrent = () => generation === currentGeneration;
    function sendValues(values) {
      if (!isCurrent()) return;
      app.handleMessage(plugin.id, {
        context: `vessels.${app.selfId}`,
        updates: [
          {
            source: {
              label: plugin.id,
            },
            timestamp: (new Date().toISOString()),
            values,
          },
        ],
      });
    }

    // Optional reads (for example the operator name when the modem has
    // no service) must not abort the whole poll
    async function safeGetData(address, quantity) {
      try {
        return await getData(address, quantity, options);
      } catch (err) {
        return null;
      }
    }

    async function fetchLegacyModem(wanIp) {
      // Mobile signal strength (registers 3-4). Only served while the
      // mobile connection is active: with no mobile link the router
      // returns a Modbus exception instead of data
      const signalData = await safeGetData(3, 2);
      let signalStrength = null;
      if (signalData) {
        signalStrength = Buffer.concat(signalData).readInt32BE(0);
        const signalBars = Math.min(Math.floor((signalStrength + 100) / 8), 5);
        const radioQuality = Math.min((signalStrength + 100) / 8, 5) / 5;
        sendValues([
          { path: 'networking.lte.rssi', value: signalStrength },
          { path: 'networking.lte.bars', value: signalBars },
          { path: 'networking.lte.radioQuality', value: radioQuality },
        ]);
      } else {
        // No mobile link: clear the signal paths so consumers do not
        // keep serving the previous values as if they were live
        sendValues([
          { path: 'networking.lte.rssi', value: null },
          { path: 'networking.lte.bars', value: null },
          { path: 'networking.lte.radioQuality', value: null },
        ]);
      }

      // GSM operator name (register 23). Unavailable while the modem
      // has no mobile connection, in which case the router returns
      // an exception instead of data
      const operatorData = await safeGetData(23, 16);
      let operator = '';
      if (operatorData) {
        operator = asciiValue(operatorData);
      }
      sendValues([
        { path: 'networking.lte.registerNetworkDisplay', value: operator || null },
      ]);

      // Network type (register 119)
      const netData = await safeGetData(119, 16);
      let networkType = '';
      if (netData) {
        networkType = asciiValue(netData);
      }
      sendValues([
        { path: 'networking.lte.connectionText', value: networkType || null },
      ]);

      if (!isCurrent()) return;
      if (signalStrength === null) {
        // The mobile-only registers failed: the router answers over
        // Modbus, but there is no mobile connection
        const wanStatus = wanIp !== '' && wanIp !== '0.0.0.0' ? `, WAN IP ${wanIp}` : '';
        app.setPluginStatus(`Connected, no mobile link${wanStatus}`);
      } else if (operator) {
        app.setPluginStatus(`Mobile: ${operator} ${signalStrength}dBm, WAN IP ${wanIp}`);
      } else {
        app.setPluginStatus(`Mobile: ${networkType}, WAN IP ${wanIp}`);
      }

      // Active SIM card (register 87)
      const simData = await safeGetData(87, 16);
      let activeSim = '';
      if (simData) {
        activeSim = Buffer.concat(simData).toString();
      }
      let usageAddress;
      switch (activeSim.slice(0, 4)) {
        case 'sim2': {
          usageAddress = 300;
          break;
        }
        default: {
          usageAddress = options.RUT240 ? 135 : 185;
          break;
        }
      }

      // Mobile data usage for the active SIM. Unavailable without
      // a mobile connection
      const usageData = await safeGetData(usageAddress, 4);
      if (usageData) {
        const usageBuf = Buffer.concat(usageData);
        const rx = usageBuf.readUInt32BE(0);
        const tx = usageBuf.readUInt32BE(4);
        sendValues([
          { path: 'networking.lte.usage.rx', value: rx },
          { path: 'networking.lte.usage.tx', value: tx },
        ]);
      } else {
        sendValues([
          { path: 'networking.lte.usage.rx', value: null },
          { path: 'networking.lte.usage.tx', value: null },
        ]);
      }
    }

    const modemPoll = options.RUTX12 ? rutx12.readModems(options.ip, options.snmp) : null;
    let routerError;
    let wanIp = '';

    try {
      // System uptime (registers 1-2), always available. A failure
      // here means the router is unreachable over Modbus, so the
      // poll aborts and is reported as an error
      const uptimeData = await getData(1, 2, options);
      if (uptimeData) {
        const modemUptime = Buffer.concat(uptimeData).readUInt32BE(0);
        sendValues([
          { path: 'networking.modem.uptime', value: modemUptime },
        ]);
      }

      // System temperature (registers 5-6), always available
      const tempData = await safeGetData(5, 2);
      if (tempData) {
        const modemTemperature = Buffer.concat(tempData).readInt32BE(0) / 10 + 273.15;
        sendValues([
          { path: 'networking.modem.temperature', value: modemTemperature },
        ]);
      }

      // WAN IP address (register 139, four 8 bit octets). Served as
      // 0.0.0.0 (or an exception) while there is no WAN connection
      const wanData = await safeGetData(139, 2);
      if (wanData) {
        wanIp = Array.from(Buffer.concat(wanData)).join('.');
      }
      sendValues([
        { path: 'networking.wan.ip', value: wanIp !== '0.0.0.0' ? wanIp : null },
      ]);

      if (!isCurrent()) return;
      if (!modemPoll) await fetchLegacyModem(wanIp);

      if ((options.RUTX12 || !options.RUT240) && options.enable_gps) {
        // GPS position (registers 143-146)
        const posData = await safeGetData(143, 4);
        if (posData) {
          const posBuf = Buffer.concat(posData);
          const modemLat = options.GPSBE
            ? posBuf.readFloatBE(0)
            : posBuf.readFloatLE(0);
          const modemLon = options.GPSBE
            ? posBuf.readFloatBE(4)
            : posBuf.readFloatLE(4);
          sendValues([
            {
              path: 'navigation.position',
              value: {
                latitude: modemLat,
                longitude: modemLon,
              },
            },
          ]);
        }

        // GPS speed (register 179, float), satellites (register 181),
        // accuracy/HDOP (register 183, float)
        const gpsData = await safeGetData(179, 6);
        if (gpsData) {
          const gpsBuf = Buffer.concat(gpsData);
          const modemSpeed = options.GPSBE
            ? gpsBuf.readFloatBE(0)
            : gpsBuf.readFloatLE(0);
          const modemSats = gpsBuf.readUInt32BE(4);
          const modemHdop = options.GPSBE
            ? gpsBuf.readFloatBE(8)
            : gpsBuf.readFloatLE(8);
          sendValues([
            { path: 'navigation.speedOverGround', value: modemSpeed },
            { path: 'navigation.gnss.satellites', value: modemSats },
            { path: 'navigation.gnss.horizontalDilution', value: modemHdop },
          ]);
        }
      }
    } catch (err) {
      routerError = err;
      if (isCurrent()) app.setPluginError(err.message);
    }

    if (modemPoll) {
      const modems = await modemPoll;
      sendValues(rutx12.modemDeltas(modems, options.snmp?.snmpLegacyModem ?? 'primary'));
      if (isCurrent() && !routerError) {
        const status = (modem) => (modem.error ? 'telemetry unavailable'
          : (modem.fields.connectionState ?? 'state unknown'));
        const wanStatus = wanIp && wanIp !== '0.0.0.0' ? `, WAN IP ${wanIp}` : '';
        if (modems.primary.error && modems.secondary.error) {
          app.setPluginError(`SNMP: ${modems.primary.error}`);
        } else {
          const primaryStatus = status(modems.primary);
          const secondaryStatus = status(modems.secondary);
          app.setPluginStatus(`Primary: ${primaryStatus}, secondary: ${secondaryStatus}${wanStatus}`);
        }
      }
    }

    if (isCurrent()) {
      timeout = setTimeout(() => {
        plugin.fetchStatus(options);
      }, options.interval * 1000);
    }
  };

  plugin.stop = function stop() {
    generation += 1;
    if (timeout) {
      clearTimeout(timeout);
      timeout = null;
    }
  };

  plugin.schema = {
    type: 'object',
    description: 'For Teltonika RUT240, 360, 950, 955, X9, X11, X12, X14 modems',
    properties: {
      RUTX12: {
        type: 'boolean',
        title: 'Enable RUTX12 dual-modem monitoring via SNMPv3',
        default: false,
      },
      snmp: {
        type: 'object',
        title: 'RUTX12 SNMPv3 settings',
        properties: {
          snmpPort: {
            type: 'integer', title: 'SNMP UDP port', default: 161, minimum: 1, maximum: 65535,
          },
          snmpUser: { type: 'string', title: 'Read-only SNMPv3 user' },
          snmpAuthProtocol: {
            type: 'string',
            title: 'Authentication type',
            enum: ['sha', 'sha256', 'sha512'],
            enumNames: ['SHA1', 'SHA256', 'SHA512'],
            default: 'sha256',
          },
          snmpAuthKey: { type: 'string', title: 'Authentication passphrase', format: 'password' },
          snmpPrivKey: { type: 'string', title: 'AES128 privacy passphrase', format: 'password' },
          snmpPrimaryIndex: {
            type: 'integer',
            title: 'SNMP index for the primary modem',
            enum: [1, 2],
            default: 1,
          },
          snmpLegacyModem: {
            type: 'string',
            title: 'Modem shown on existing Signal K LTE paths',
            enum: ['primary', 'secondary'],
            default: 'primary',
          },
        },
      },
      RUT240: {
        type: 'boolean',
        title: 'Select only in case using RUT240 with older firmware than 7.x',
        default: false,
      },
      enable_gps: {
        type: 'boolean',
        title: 'Get GPS position from the RUT',
        default: true,
      },
      GPSBE: {
        type: 'boolean',
        title: 'Select only in case GPS data is big endian (usualy identified by unexpected values for longitude and latitude).',
        default: false,
      },
      ip: {
        type: 'string',
        default: '192.168.1.1',
        title: 'Modem IP address',
      },
      port: {
        type: 'integer',
        default: 502,
        title: 'Modem Modbus port (note: Modbus must be enabled on the router)',
      },
      interval: {
        type: 'integer',
        default: 60,
        title: 'How often to fetch the status (in seconds)',
      },
    },
  };
  return plugin;
};
