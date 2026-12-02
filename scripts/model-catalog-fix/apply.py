"""Apply the dated, vendor-checked Coding CN catalog correction to a local build.
No inference requests, credentials or user settings are handled by this script.
"""
import json,sys
from pathlib import Path
here=Path(__file__).resolve().parent
snapshot=json.loads((here/'zai-coding-cn-2026-11-30.json').read_text())
runtime=Path(sys.argv[1]).resolve()
sdk=runtime/'resources/server/standalone/node_modules/@earendil-works/pi-ai/dist'
registry=sdk/'models.js';catalog=sdk/'providers/data/zai-coding-cn.json'
assert registry.is_file() and catalog.is_file()
old=registry.read_text();anchor='    setProvider(provider) {\n'
assert old.count(anchor)==1 and 'LH_ZAI_CN_CATALOG_FIX' not in old
allowed=json.dumps(snapshot['allowedModels'])
replacement=anchor+'''        // LH_ZAI_CN_CATALOG_FIX: dated vendor-confirmed Coding Plan roster.
        // Wrap the host's overlay too: a stale refresh must not reintroduce invalid IDs.
        if (provider.id === "zai-coding-cn") {
            const original = provider;
            const allowed = new Set(ALLOWED);
            const filter = rows => rows.filter(model => allowed.has(model.id));
            provider = { ...original,
                getModels: () => filter(original.getModels()),
                getAllModels: () => filter(original.getAllModels?.() ?? original.getModels()),
            };
        }
'''.replace('ALLOWED',allowed)
new=old.replace(anchor,replacement)
for p in [registry,catalog]:
 backup=p.with_name(p.name+'.before-zai-fix')
 with backup.open('xb') as f:f.write(p.read_bytes())
registry.write_text(new)
catalog.write_text(json.dumps({'openai-completions':{'chat:'+m['id']:m for m in snapshot['models']}},ensure_ascii=False,indent=2)+'\n')
print('Patched Coding CN catalog and lookup boundary:',runtime)
