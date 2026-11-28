"""Run the production config in a disposable copy. Pass the real checkout as argv[1]."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory

here = Path(__file__).resolve().parent
repo = Path(sys.argv[1]).resolve()
out = here / 'measurements'
out.mkdir(exist_ok=True)
expected_js = (5843363, '69449c0f6fb6007c0223fac5fb25c47117220ad2af612755f44c5ea3ba6fc776')
one_copy = {'react','react-dom','scheduler'}

def sha(file):
    return hashlib.sha256(file.read_bytes()).hexdigest()

def run(args, cwd):
    subprocess.run(args, cwd=cwd, check=True)

def copy(source, target):
    # Compiler and package inputs are read-only. Copy writable project inputs separately.
    def link_or_copy(source_file, target_file):
        try:
            os.link(source_file, target_file)
        except OSError:
            shutil.copy2(source_file, target_file)
    shutil.copytree(source, target, symlinks=True, copy_function=link_or_copy)

with TemporaryDirectory(prefix='build-',dir=here) as directory:
    app = Path(directory)
    for name in ('package.json','tsconfig.json','esbuild.config.mjs','THIRD_PARTY_NOTICES.md'):
        shutil.copy2(repo/name,app/name)
    for name in ('src','scripts'):
        shutil.copytree(repo/name,app/name)
    copy(repo/'node_modules',app/'node_modules')
    vendor = app/'size-probe'
    deps = vendor/'node_modules'
    deps.mkdir(parents=True)
    for package in sorted((here/'node_modules').iterdir()):
        if package.name in one_copy:
            assert json.loads((package/'package.json').read_text())['version'] == json.loads((app/'node_modules'/package.name/'package.json').read_text())['version']
        elif not package.name.startswith('.'):
            copy(package,deps/package.name)
    config = app/'esbuild.config.mjs'
    original = config.read_text()
    hook = 'await writeFile(bundle.path, bundle.contents);'
    assert original.count(hook) == 1
    # Save the metadata and any extra output only after all original release guards passed.
    config.write_text(original.replace(hook, hook + """
    await writeFile('probe-meta.json', JSON.stringify(result.metafile));
    for (const output of result.outputFiles.slice(1)) await writeFile(output.path, output.contents);"""))
    view = app/'src/interaction/ChatView.tsx'
    original_view = view.read_text()
    render = 'this.root.render(<ChatTabs plugin={this.plugin} registerTabOpener={this.registerTabOpener} historyTrigger={this.historyTrigger} />);'
    assert original_view.count(render) == 1
    rows = {}
    for key in ('empty','aria','base','radix'):
        view.write_text(original_view)
        if key != 'empty':
            shutil.copy2(here/'fixtures'/f'{key}.tsx.txt',vendor/'controls.tsx')
            mounted = render.replace('render(<ChatTabs', 'render(<><Controls container={this.contentEl}/><ChatTabs').replace('/>);', '/></>);')
            view.write_text("import {Controls} from '../../size-probe/controls';\n" + original_view.replace(render, mounted))
            run(['node','node_modules/typescript/bin/tsc','--noEmit','--skipLibCheck','--target','ES2021','--module','ESNext','--moduleResolution','bundler','--jsx','react-jsx','size-probe/controls.tsx'],app)
        run(['node','esbuild.config.mjs','production'],app)
        target = out/key
        target.mkdir(exist_ok=True)
        shutil.copy2(app/'probe-meta.json',target/'metafile.json')
        meta = json.loads((target/'metafile.json').read_text())
        files = {}
        for name,data in meta['outputs'].items():
            source = app/name
            assert data['bytes'] == source.stat().st_size
            assert app.name.encode() not in source.read_bytes() and here.name.encode() not in source.read_bytes()
            for dep in one_copy:
                assert not any('size-probe/node_modules/'+dep+'/' in item for item in data['inputs'])
            shutil.copy2(source,target/Path(name).name)
            files[name] = {'bytes':data['bytes'],'sha256':sha(source)}
        if key == 'empty':
            assert (files['main.js']['bytes'],files['main.js']['sha256']) == expected_js
        else:
            assert meta['outputs']['main.js']['inputs']['size-probe/controls.tsx']['bytesInOutput'] > 0
        rows[key] = {'outputs':files,'jsDelta':files['main.js']['bytes']-expected_js[0]}
    (out/'sizes.json').write_text(json.dumps(rows,indent=2)+'\n')
    (out/'metafiles.sha256').write_text(''.join(f'{sha(out/key/"metafile.json")}  {key}/metafile.json\n' for key in rows))
    print(json.dumps(rows,indent=2))
