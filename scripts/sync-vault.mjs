#!/usr/bin/env node
// Copies build artifacts into the Obsidian test vaults. data.json stays untouched.
import { access, copyFile, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { constants } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const targets = process.env.SCRIBE_VAULT_PLUGIN_DIR
	? [process.env.SCRIBE_VAULT_PLUGIN_DIR]
	: [
			join(homedir(), 'Desktop/Scribe/.obsidian/plugins/scribe-ai'),
			join(homedir(), 'Desktop/Project/houde/.obsidian/plugins/scribe-ai'),
		];
const artifacts = ['main.js', 'manifest.json', 'styles.css'];
await Promise.all(artifacts.map(name => access(join(root, name), constants.R_OK)));

const failed = [];
for (const target of targets) {
	try {
		await mkdir(target, { recursive: true });
		const staged = await mkdtemp(join(target, '.scribe-sync-'));
		try {
			for (const name of artifacts) await copyFile(join(root, name), join(staged, name));
			// Rename replaces an old symlink without changing its target.
			for (const name of artifacts) await rename(join(staged, name), join(target, name));
		} finally {
			await rm(staged, { recursive: true, force: true });
		}
		console.log(`Synced ${artifacts.join(', ')} -> ${target}`);
	} catch (error) {
		// one vault failing (locked, sandboxed, missing) must not stop the others
		failed.push(`${target}: ${error instanceof Error ? error.message : String(error)}`);
	}
}
if (failed.length) throw new Error(`Sync failed for ${failed.length}/${targets.length} vault(s).\n${failed.join('\n')}`);
