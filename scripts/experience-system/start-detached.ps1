param(
    [string]$PythonExe,
    [string]$ServicePath,
    [string]$HostName,
    [int]$Port,
    [string]$DbPath,
    [string]$OutLog,
    [string]$ErrLog,
    [string]$PidFile
)

$ErrorActionPreference = 'Stop'

$argString = '"{0}" --host {1} --port {2} --db "{3}" --warm-rerank' -f $ServicePath, $HostName, $Port, $DbPath
$process = Start-Process -FilePath $PythonExe -ArgumentList $argString `
    -RedirectStandardOutput $OutLog -RedirectStandardError $ErrLog `
    -WindowStyle Hidden -PassThru
Set-Content -LiteralPath $PidFile -Value $process.Id -Encoding ASCII -NoNewline
