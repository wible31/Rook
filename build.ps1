param([string]$NodeZip)
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
$stage = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString())
$package = Join-Path $stage 'Rook'
$runtime = New-Item -ItemType Directory -Force -Path "$package/runtime"
$node = 'node-v26.13.1-win-x64'
if (!$NodeZip) {
    $NodeZip = "$stage/$node.zip"
    Invoke-WebRequest "https://nodejs.org/dist/v26.13.1/$node.zip" -OutFile $NodeZip
}
if ((Get-FileHash $NodeZip).Hash -ne 'E2EDDA75BFB089654705CF65A13B58933BFD5F57148E8EBDA916F58A2474F1F7') { throw 'Node SHA256 mismatch' }
Add-Type -AssemblyName System.IO.Compression.FileSystem
$archive = [IO.Compression.ZipFile]::OpenRead((Resolve-Path $NodeZip).Path)
try {
    [IO.Compression.ZipFileExtensions]::ExtractToFile($archive.GetEntry("$node/node.exe"), "$runtime/node.exe")
    [IO.Compression.ZipFileExtensions]::ExtractToFile($archive.GetEntry("$node/LICENSE"), "$runtime/Node.js LICENSE.txt")
} finally { $archive.Dispose() }
Copy-Item 'Rook.js','Rook.cmd','release.json','Папка сохранения.txt','Как пользоваться.txt' $package
Compress-Archive -Path $package -DestinationPath 'Rook-Windows-x64.zip' -Force
Get-FileHash 'Rook-Windows-x64.zip'
