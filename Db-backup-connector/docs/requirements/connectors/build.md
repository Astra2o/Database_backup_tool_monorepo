wails build -platform windows/amd64 -ldflags "-s -w" -trimpath -clean

wails build -platform windows/amd64 -ldflags="-s -w" -trimpath -nsis




$env:PATH = "C:\Program Files (x86)\NSIS;C:\Program Files (x86)\NSIS\Bin;" + $env:PATH; makensis /VERSION; cd "D:\aman_ek\ek_project\Database_backup_tool\Db-backup-connector"; wails build -platform windows/amd64 -ldflags="-s -w" -trimpath -nsis