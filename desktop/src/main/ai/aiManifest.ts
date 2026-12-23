/**
 * The optional AI add-on: what is downloaded when an admin asks for it.
 *
 * None of these files are in the installer. Each is pinned to one exact
 * version and checked against its SHA-256 before it is used, so changing the
 * model or the runtime means changing this file.
 *
 * - Runtime: llama.cpp's `llama-server` (MIT), from its GitHub releases.
 * - Model: Qwen3 0.6B (Apache-2.0), 4-bit GGUF, from Hugging Face.
 */

export interface AiFile {
    name: string;
    url: string;
    bytes: number;
    sha256: string;
}

export interface AiManifest {
    /** Changes whenever a file below changes; an older install is replaced. */
    version: string;
    modelName: string;
    model: AiFile;
    /** Keyed by `${process.platform}-${process.arch}`. */
    runtimes: Record<string, AiFile>;
}

const LLAMA_BUILD = 'b11669';

function runtime(asset: string, bytes: number, sha256: string): AiFile {
    const name = `llama-${LLAMA_BUILD}-bin-${asset}`;
    return { name, bytes, sha256, url: `https://github.com/ggml-org/llama.cpp/releases/download/${LLAMA_BUILD}/${name}` };
}

export const AI_MANIFEST: AiManifest = {
    version: `qwen3-0.6b-q4km+llama-${LLAMA_BUILD}`,
    modelName: 'Qwen3 0.6B',
    model: {
        name: 'Qwen3-0.6B-Q4_K_M.gguf',
        bytes: 396705472,
        sha256: 'ac2d97712095a558e31573f62f466a3f9d93990898b0ec79d7c974c1780d524a',
        url: 'https://huggingface.co/unsloth/Qwen3-0.6B-GGUF/resolve/50968a4468ef4233ed78cd7c3de230dd1d61a56b/Qwen3-0.6B-Q4_K_M.gguf'
    },
    runtimes: {
        'win32-x64': runtime('win-cpu-x64.zip', 19537886, '37b3efcf962847ca869745fd4ccf7f5e7e8dacfeff9fa3523b4ca8cdc66d632b'),
        'win32-arm64': runtime('win-cpu-arm64.zip', 12442177, '9cff39ffed17edcd03a7d876073f74d7b48cd43a1e5eafdd59ee094185ad871b'),
        'darwin-arm64': runtime('macos-arm64.tar.gz', 12191582, 'dbed55493d72bc1ba2babc8770d669c2289b5bc4ee9fb2a4dfc158d45b7d13fd'),
        'darwin-x64': runtime('macos-x64.tar.gz', 11677404, 'cab28238d78158109b48deb27b05d50e0dcef56275d2e76da9ca8281526c7532'),
        'linux-x64': runtime('ubuntu-x64.tar.gz', 17851611, 'cf07c1c112d709bd67e522017471de57ed0ec8bea031d732c5422351c07f65ac'),
        'linux-arm64': runtime('ubuntu-arm64.tar.gz', 13900160, '9ac6fda2058d35677608a06f751a50122ddfa4ce0ddb7f084466b8e79b6d4a99')
    }
};
