param(
    [Parameter(Mandatory = $true)][string]$Source,
    [Parameter(Mandatory = $true)][string]$Destination
)

# Build a Windows .ico containing PNG-encoded frames at 16/32/48/64/128/256.
# PNG frames keep the file small *and* preserve the alpha channel, which
# matters for Start Menu / taskbar rendering on modern Windows. We pin the
# canvas to a square so a slightly non-square source PNG (the ChatGPT export
# is 1024x1024 already) does not get squashed.

Add-Type -AssemblyName System.Drawing

$ErrorActionPreference = 'Stop'
$src = [System.IO.Path]::GetFullPath($Source)
$dst = [System.IO.Path]::GetFullPath($Destination)

if (-not (Test-Path -LiteralPath $src)) {
    throw "Source not found: $src"
}

$sizes = 16, 32, 48, 64, 128, 256

$img = [System.Drawing.Image]::FromFile($src)
try {
    $pngBlobs = New-Object 'System.Collections.Generic.List[byte[]]'

    foreach ($size in $sizes) {
        $bmp = New-Object System.Drawing.Bitmap $size, $size, ([System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
        $gfx = [System.Drawing.Graphics]::FromImage($bmp)
        try {
            $gfx.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
            $gfx.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
            $gfx.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
            $gfx.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
            $gfx.Clear([System.Drawing.Color]::Transparent)
            $gfx.DrawImage($img, (New-Object System.Drawing.Rectangle 0, 0, $size, $size))
        } finally {
            $gfx.Dispose()
        }

        $ms = New-Object System.IO.MemoryStream
        try {
            $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
            $pngBlobs.Add($ms.ToArray())
        } finally {
            $ms.Dispose()
        }
        $bmp.Dispose()
    }
} finally {
    $img.Dispose()
}

$fs = [System.IO.File]::Create($dst)
$bw = New-Object System.IO.BinaryWriter $fs
try {
    # ICONDIR
    $bw.Write([uint16]0)          # reserved
    $bw.Write([uint16]1)          # type = .ICO
    $bw.Write([uint16]$sizes.Count)

    $headerSize = 6
    $entrySize  = 16
    $offset     = $headerSize + ($entrySize * $sizes.Count)

    for ($i = 0; $i -lt $sizes.Count; $i++) {
        $size  = $sizes[$i]
        $blob  = $pngBlobs[$i]
        $byte  = if ($size -ge 256) { [byte]0 } else { [byte]$size }

        $bw.Write($byte)                 # width  (0 == 256)
        $bw.Write($byte)                 # height (0 == 256)
        $bw.Write([byte]0)               # palette
        $bw.Write([byte]0)               # reserved
        $bw.Write([uint16]1)             # color planes
        $bw.Write([uint16]32)            # bpp
        $bw.Write([uint32]$blob.Length)  # bytes
        $bw.Write([uint32]$offset)       # data offset
        $offset += $blob.Length
    }

    foreach ($blob in $pngBlobs) {
        $bw.Write($blob)
    }
} finally {
    $bw.Dispose()
    $fs.Dispose()
}

Write-Host ("Wrote {0} ({1} bytes, {2} frames)" -f $dst, (Get-Item -LiteralPath $dst).Length, $sizes.Count)
