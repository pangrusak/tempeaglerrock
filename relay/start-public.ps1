param(
  [string]$PublicHost = '',
  [int]$PortStart = 30000,
  [int]$PortEnd = 30063,
  [switch]$DisableUpnp
)

$ErrorActionPreference = 'Stop'

if ($PortStart -lt 1 -or $PortEnd -gt 65535 -or $PortEnd -lt $PortStart) {
  throw 'Choose a valid UDP port range from 1 through 65535.'
}

if (-not $PublicHost) {
  try {
    $PublicHost = (Invoke-RestMethod -Uri 'https://api.ipify.org' -TimeoutSec 8).ToString().Trim()
  } catch {
    throw 'Could not discover the public IP. Pass it with -PublicHost <IPv4 address>.'
  }
}

$parsedAddress = $null
if (-not [System.Net.IPAddress]::TryParse($PublicHost, [ref]$parsedAddress) -or
    $parsedAddress.AddressFamily -ne [System.Net.Sockets.AddressFamily]::InterNetwork) {
  throw 'PublicHost must be a public IPv4 address.'
}

$env:CRONUS_UDP_PUBLIC_HOST = $PublicHost
$env:CRONUS_UDP_PUBLIC_PORT_START = $PortStart.ToString()
$env:CRONUS_UDP_PUBLIC_PORT_END = $PortEnd.ToString()
$env:CRONUS_UDP_UPNP = if ($DisableUpnp) { 'false' } else { 'true' }
$env:CRONUS_UDP_PRESERVE_GUEST_PORT = if ($DisableUpnp) { 'false' } else { 'true' }

Write-Host "Starting relay with public UDP ingress at ${PublicHost}:$PortStart-$PortEnd."
if ($DisableUpnp) {
  Write-Host 'UPnP mapping disabled; forward this UDP range to this PC in the router app.'
} else {
  Write-Host 'The relay will request per-session UDP mappings through UPnP.'
}
Write-Host 'Windows Firewall must allow this UDP range.'
node ./src/server.js
