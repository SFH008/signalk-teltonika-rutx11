Teltonika RUT modem plugin for Signal K
=======================================

This plugin makes status information from your Teltonika RUT (for example [RUTX11](https://teltonika-networks.com/product/rutx11/)) boat router available to Signal K.

The data model is roughly equivalent to [signalk-netgear-lte-status](https://www.npmjs.com/package/signalk-netgear-lte-status).

## Supported modems:

* RUT240, RUT360, RUT950, RUT955, RUTX9, RUTX11 and RUTX14 
* RUTX12 with the [dual-modem setup](#rutx12-dual-modem-setup) below

## Usage

* Install this plugin to Signal K
* [Enable Modbus TCP Server](https://wiki.teltonika-networks.com/view/RUTX11_Monitoring_via_Modbus) in your RUTxxx device
  -   Note: set "connection timeout =  60  and switch OFF "keep persistent connection"
* Enable the plugin and set the Modbus connection details you configured for the router

## RUTX12 dual-modem setup

1. Enable the [RUTX12 Modbus TCP server](https://wiki.teltonika-networks.com/view/RUTX12_Modbus#Modbus_TCP_Server) on the router's LAN (TCP port 502, Device ID 1). The plugin reads router uptime, temperature, WAN IP and optional GNSS from Modbus.
2. Enable [SNMPv3](https://wiki.teltonika-networks.com/view/RUTX12_SNMP#SNMP_v3_users) on the router's LAN (UDP port 161 by default). Create a **read-only** user with **Authentication and privacy**, **SHA256** and **AES128**. If you restrict the user's MIB subtree, allow `1.3.6.1.4.1.48690.2.2.1`.
3. In Signal K, enable **RUTX12 dual-modem monitoring via SNMPv3** and enter the SNMPv3 settings. Match the authentication type and both passphrases to the router's settings.
4. Compare the two modem readings with the RutOS mobile status page. If the roles appear reversed, set **SNMP index for the primary modem** to `2`.

The plugin publishes each modem under `networking.lte.modems.primary.*` and `networking.lte.modems.secondary.*`. It mirrors the primary modem to the existing `networking.lte.*` paths by default. Change the modem used by those paths in the RUTX12 settings if needed. Daily RX and TX are reported in bytes per modem. `networking.wan.ip` is the router's WAN IP.

RUTX12 dual-modem polling is covered by automated tests with simulated responses. Verify the readings on your RutOS version before relying on them.

## Changes

See [Changelog](CHANGELOG.md)
