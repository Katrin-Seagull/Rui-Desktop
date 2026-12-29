# ocr.ps1 - локальный OCR через Tesseract (rus+eng). Текст в stdout, на сервер ничего не уходит.
# Использование: ocr.ps1 -Path <png> [-Psm '3 11']
#   -Path  путь к PNG/JPG/TIFF с текстом.
#   -Psm   режимы сегментации Tesseract через пробел; по умолчанию '3 11' = два прогона
#          (psm 3 - полная страница, psm 11 - разреженный текст) и мерж результатов
#          (объединение непустых строк без точных дублей, порядок первый-прон).
# Окружение: OMP_THREAD_LIMIT=2 (не душить CPU).
# Если Tesseract не найден - честная подсказка и exit 1.
# Установка 28.12: winget install -e --id UB-Mannheim.TesseractOCR (silent, без UAC);
# rus-данные доложены из official tessdata в %USERPROFILE%\tessdata (eng+osd скопированы туда же).
param(
  [Parameter(Mandatory = $true)][string]$Path,
  [string]$Psm = '3 11'
)
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}

# Ищем tesseract: сначала в PATH, затем в стандартных местах установки winget/MSI.
$tec = $null
$cmd = Get-Command tesseract -ErrorAction SilentlyContinue
if ($cmd) { $tec = $cmd.Source }
else {
  $candidates = @()
  if ($env:ProgramFiles) { $candidates += (Join-Path $env:ProgramFiles 'Tesseract-OCR\tesseract.exe') }
  $pf86 = ${env:ProgramFiles(x86)}
  if ($pf86) { $candidates += (Join-Path $pf86 'Tesseract-OCR\tesseract.exe') }
  foreach ($c in $candidates) { if (Test-Path -LiteralPath $c) { $tec = $c; break } }
}
if (-not $tec) {
  Write-Output 'Tesseract не установлен: winget install Tesseract-OCR'
  exit 1
}
if (-not (Test-Path -LiteralPath $Path)) {
  Write-Output ("FILE NOT FOUND: " + $Path)
  exit 1
}

# Языковые данные: пользовательский каталог с rus.traineddata подключаем через TESSDATA_PREFIX,
# иначе tesseract возьмёт eng из каталога установки и кириллица распознаётся латинскими гомоглифами.
$tdUser = Join-Path $env:USERPROFILE 'tessdata'
if ((Test-Path -LiteralPath (Join-Path $tdUser 'rus.traineddata')) -and -not $env:TESSDATA_PREFIX) {
  $env:TESSDATA_PREFIX = $tdUser
}
$env:OMP_THREAD_LIMIT = '2'
$psms = @($Psm -split '\s+' | Where-Object { $_ })
$lines = New-Object System.Collections.Generic.List[string]
$seen = New-Object System.Collections.Generic.HashSet[string]

foreach ($psm in $psms) {
  $base = Join-Path $env:TEMP ('ocr-' + [guid]::NewGuid().ToString('N'))
  $prevEap = $ErrorActionPreference
  try {
    $ErrorActionPreference = 'Continue'
    & $tec $Path $base -l rus+eng --psm $psm 2>$null
    $code = $LASTEXITCODE
    $ErrorActionPreference = $prevEap
    if ($code -ne 0) {
      Write-Output ("TESSERACT FAILED: psm=" + $psm + " exit=" + $code)
      exit 1
    }
    $txtFile = "$base.txt"
    if (Test-Path -LiteralPath $txtFile) {
      $txt = [System.IO.File]::ReadAllText($txtFile, [System.Text.Encoding]::UTF8)
      foreach ($line in ($txt -split "\r?\n")) {
        $t = $line.Trim()
        if ($t -and $seen.Add($t)) { $lines.Add($t) }
      }
    }
  }
  finally {
    $ErrorActionPreference = $prevEap
    Remove-Item -LiteralPath $base, "$base.txt" -ErrorAction SilentlyContinue
  }
}

if ($lines.Count -gt 0) { Write-Output ($lines -join "`n") }
exit 0
