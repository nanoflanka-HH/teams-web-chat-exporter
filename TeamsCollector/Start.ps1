[CmdletBinding()]
param([switch]$SelfTest)

$ErrorActionPreference = 'Stop'
$project = Join-Path $PSScriptRoot 'Desktop\WorkAssistant.Desktop.csproj'
$output = Join-Path $PSScriptRoot 'Desktop\bin\Release\net10.0-windows'

if (-not (Get-Command dotnet -ErrorAction SilentlyContinue)) {
	throw 'Install the .NET 10 SDK yourself before running WorkAssistant. This script does not install software.'
}

& dotnet build $project --configuration Release --nologo --verbosity quiet
if ($LASTEXITCODE -ne 0) {
	throw "Desktop build failed (exit $LASTEXITCODE)."
}

if ($SelfTest) {
	& dotnet (Join-Path $output 'WorkAssistant.Desktop.dll') --self-test
	if ($LASTEXITCODE -ne 0) { throw "Desktop self-test failed (exit $LASTEXITCODE)." }
} else {
	Start-Process -FilePath (Join-Path $output 'WorkAssistant.Desktop.exe') -WorkingDirectory $PSScriptRoot
}