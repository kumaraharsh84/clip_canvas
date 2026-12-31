# Reads the text in the picture $env:CLIPCANVAS_IMAGE with Windows' own text
# recognition, which works offline. Run by ocr.js, which passes this text as
# -Command: only single quotes in here, or they would end up as arguments.
#
# Writes a line per word: the number of its line, x, y, width, height, the word,
# with tabs between; or "no-engine" when Windows has no language to read with.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
$null = [Windows.Storage.Streams.IRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics, ContentType = WindowsRuntime]
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]

$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
} | Select-Object -First 1
function Wait-For($operation, $type) {
  $task = $asTask.MakeGenericMethod($type).Invoke($null, @($operation))
  $task.Wait()
  $task.Result
}

$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
if (-not $engine) { 'no-engine'; exit }

$file = Wait-For ([Windows.Storage.StorageFile]::GetFileFromPathAsync($env:CLIPCANVAS_IMAGE)) ([Windows.Storage.StorageFile])
$stream = Wait-For ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
$decoder = Wait-For ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])

# Text on a screen is small: twice as large, fewer characters are missed.
# (Larger still, more are.) As far as the engine and memory allow.
$w = $decoder.PixelWidth; $h = $decoder.PixelHeight
$scale = [Math]::Min(2, [Math]::Min([Windows.Media.Ocr.OcrEngine]::MaxImageDimension / [Math]::Max($w, $h), [Math]::Sqrt(4e7 / ($w * $h))))
$transform = New-Object Windows.Graphics.Imaging.BitmapTransform
$transform.ScaledWidth = [Math]::Max(1, [Math]::Floor($w * $scale))
$transform.ScaledHeight = [Math]::Max(1, [Math]::Floor($h * $scale))
$transform.InterpolationMode = [Windows.Graphics.Imaging.BitmapInterpolationMode]::Fant
$bitmap = Wait-For ($decoder.GetSoftwareBitmapAsync(
  [Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8, [Windows.Graphics.Imaging.BitmapAlphaMode]::Premultiplied, $transform,
  [Windows.Graphics.Imaging.ExifOrientationMode]::IgnoreExifOrientation,
  [Windows.Graphics.Imaging.ColorManagementMode]::DoNotColorManage)) ([Windows.Graphics.Imaging.SoftwareBitmap])

$result = Wait-For ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
$n = 0
foreach ($line in $result.Lines) {
  foreach ($word in $line.Words) {
    $r = $word.BoundingRect
    (@($n, [int]$r.X, [int]$r.Y, [int]$r.Width, [int]$r.Height, $word.Text) -join [char]9)
  }
  $n++
}
