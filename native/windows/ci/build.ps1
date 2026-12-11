# 编译并发布原生 App：WinUI 3 / .NET 8 / NativeAOT / 非打包 / 自包含（win-x64）。产物：out/app/（Crane.exe + Windows App SDK 运行库）。
. (Join-Path $PSScriptRoot "common.ps1")
dotnet --version
$app = Join-Path $Out "app"
if (Test-Path $app) { Remove-Item -Recurse -Force $app }
Invoke-Checked "dotnet publish" {
  dotnet publish (Join-Path $Native "src/Crane.App/Crane.App.csproj") -c Release -r win-x64 -p:Platform=x64 -o $app "-bl:$(Join-Path $Out 'build.binlog')" -nologo
}
$exe = Join-Path $app "Crane.exe"
if (-not (Test-Path $exe)) { throw "没有生成 $exe" }
$exeBytes = (Get-Item $exe).Length
$dirBytes = Get-DirBytes $app
@{ exeBytes = $exeBytes; appDirBytes = $dirBytes } | ConvertTo-Json | Set-Content (Join-Path $Out "build.json") -Encoding utf8
Add-Summary "### 原生 App 构建`n`n| 项 | 字节 |`n|---|---:|`n| Crane.exe（NativeAOT） | $exeBytes |`n| 发布目录（含 Windows App SDK 运行库） | $dirBytes |`n"
