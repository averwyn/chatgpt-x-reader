# AAC-LC 解码器

`aac_lc.wasm` 仅供云端 VAD 使用。入口 [lib.rs](lib.rs) 给每个批次创建独立的解码状态。调用方先校验 MP4 的时钟、AAC-LC 配置和声道数，逐包传入原始帧，每个声道读取 1,024 个浮点采样。遇到不支持的音频，调用方会退回普通静音检测。

## 复现构建

仓库包含编译好的 Wasm，部署时不需要 Rust。要在仓库根目录重新构建，可用 Rust 1.89.0 和 `wasm32-unknown-unknown` 目标执行以下命令。构建产物在忽略的 `work` 目录中。

```powershell
rustup target add wasm32-unknown-unknown --toolchain 1.89.0
$cargoHome = if ($env:CARGO_HOME) { $env:CARGO_HOME } else { Join-Path $HOME ".cargo" }
$rustupHome = if ($env:RUSTUP_HOME) { $env:RUSTUP_HOME } else { Join-Path $HOME ".rustup" }
$env:RUSTFLAGS = "--remap-path-prefix=$cargoHome=/cargo --remap-path-prefix=$rustupHome=/rustup --remap-path-prefix=$((Get-Location).Path)=/project"
cargo +1.89.0 build --manifest-path src/cloud/decoder/Cargo.toml --locked --release --target wasm32-unknown-unknown --target-dir work/vad/target
```

路径映射用于避免把本地用户名编入 Wasm，建议在单独的 PowerShell 会话运行。核对 `work/vad/target/wasm32-unknown-unknown/release/aac_lc.wasm`，用它更新本目录中的同名文件后运行 `npm test` 和 `npm run smoke:vad`。当前文件的 SHA-256 为 `bd36f7e894e23b6f7c9ecc8fc45d594a4dd67b9cf3fa654dcd3b6975190a42bb`。

## 第三方源码与许可

解码器使用未经修改的 [symphonia-codec-aac 0.5.5](https://crates.io/crates/symphonia-codec-aac/0.5.5) 和 [symphonia-core 0.5.5](https://crates.io/crates/symphonia-core/0.5.5)。Copyright (c) 2019-2022 The Project Symphonia Developers. 两者的源码遵循 [Mozilla Public License 2.0](https://mozilla.org/MPL/2.0/)，可从上述链接下载，也可按 [Cargo.lock](Cargo.lock) 用 Cargo 获取。其余依赖的许可见 [LICENSES.txt](LICENSES.txt)。

[Silero VAD](https://github.com/snakers4/silero-vad) 和 [Syrinx](https://github.com/kuralle/syrinx/tree/main/packages/silero-vad) 的模型与推理代码通过 npm 单独安装，均使用 MIT 许可，不包含在此 AAC 模块内。
