import { createHash } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { lstat, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import type { GeneratedMediaRef } from '../../types';
import { sameVersion } from '../../tools/support/pathUtils';
import { openStoredFile } from './jsonFile';
import { isGeneratedMediaRef } from './paths';

async function checkMedia(vaultRoot: string, configDir: string, media: GeneratedMediaRef, pcm = false) {
	if (!isGeneratedMediaRef(media)) throw new Error('媒体文件路径无效。');
	const path = media.path.toLowerCase();
	const config = configDir.replace(/\\/gu, '/').toLowerCase();
	if (path === config || path.startsWith(config + '/')) throw new Error('不能预览配置目录中的文件。');
	const absolute = join(await realpath(vaultRoot), media.path);
	const changed = () => new Error('媒体文件的位置或内容已变化，请核对原文件。');
	if (await realpath(absolute) !== absolute) throw new Error('媒体文件的位置已变化。');
	const { file, stat } = await openStoredFile(absolute);
	let wave: Buffer<ArrayBuffer> | undefined;
	try {
		const expected = media.integrity;
		if (expected && stat.size !== expected.bytes) throw changed();
		if (pcm && (!stat.size || stat.size > 8 * 1024 * 1024 || stat.size % 2)) throw new Error('PCM 音频大小无效。');
		// 裸音频直接读入 WAV 数据区，其余媒体只保留一块固定大小的缓冲。
		if (pcm) wave = Buffer.alloc(44 + stat.size);
		if (expected || wave) {
			const hash = expected && createHash('sha256');
			const buffer = wave ?? Buffer.allocUnsafe(Math.min(stat.size, 256 * 1024));
			for (let offset = 0; offset < stat.size;) {
				const start = wave ? 44 + offset : 0;
				const { bytesRead } = await file.read(buffer, start, Math.min(buffer.length - start, stat.size - offset));
				if (!bytesRead) throw changed();
				hash?.update(buffer.subarray(start, start + bytesRead));
				offset += bytesRead;
			}
			if (hash && hash.digest('hex') !== expected?.sha256) throw changed();
		}
	} finally { await file.close(); }
	// 关闭和路径解析也会等待。交付前最后比较文件版本，不再重复读取正文。
	if (await realpath(absolute) !== absolute || !sameVersion(await lstat(absolute), stat)) throw changed();
	return { absolute, wave };
}

export async function resolveGeneratedMediaPath(vaultRoot: string, configDir: string, media: GeneratedMediaRef): Promise<string> {
	return (await checkMedia(vaultRoot, configDir, media)).absolute;
}

export async function readGeneratedPcmAsWave(vaultRoot: string, configDir: string, media: GeneratedMediaRef): Promise<Uint8Array<ArrayBuffer>> {
	const wave = (await checkMedia(vaultRoot, configDir, media, true)).wave!;
	if (media.sampleRate === undefined) throw new Error('PCM 音频缺少采样率。');
	wave.write('RIFF', 0);
	wave.writeUInt32LE(wave.length - 8, 4);
	wave.write('WAVEfmt ', 8);
	wave.writeUInt32LE(16, 16);
	// Agent Plan PCM 的裸采样为 16-bit little-endian 单声道。
	wave.writeUInt16LE(1, 20);
	wave.writeUInt16LE(1, 22);
	wave.writeUInt32LE(media.sampleRate, 24);
	wave.writeUInt32LE(media.sampleRate * 2, 28);
	wave.writeUInt16LE(2, 32);
	wave.writeUInt16LE(16, 34);
	wave.write('data', 36);
	wave.writeUInt32LE(wave.length - 44, 40);
	return wave;
}
