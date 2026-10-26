"""Read-only local JS inspection and download public OpenCLI documentation.
Does not load extensions, use browser accounts, or execute inspected code.
"""
from pathlib import Path
import json
import re
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / 'docs' / 'research' / 'integration'
OUT.mkdir(parents=True, exist_ok=True)
for name, remote in {
    'opencli-browser-bridge.md': 'docs/guide/browser-bridge.md',
    'opencli-extension.md': 'extension/README.md',
    'opencli-extension-manifest.json': 'extension/manifest.json',
}.items():
    url = 'https://raw.githubusercontent.com/jackwener/opencli/main/' + remote
    try:
        with urllib.request.urlopen(url, timeout=25) as response:
            data = response.read(250000)
        (OUT / name).write_bytes(data)
        print(name, len(data))
    except Exception as exc:
        print(name, type(exc).__name__, str(exc))

base = ROOT / 'third_party' / '1688-purchase-assistant'
terms = ['onMessageExternal', 'externally_connectable', 'imageSearch',
         'newImageSearch', 'similar_search', 'youyuan', 'postMessage',
         'contentScriptMessageHostWebAppChannelId', 'iframe', 'sidePanel.open']
results = []
for relative in ['static/background/index.js', 'sidepanel.96be0ed4.js',
                 'installationChecker.1c3dad9b.js', 'FloatingAssistant.d52f9211.js']:
    text = (base / relative).read_text(encoding='utf-8')
    for term in terms:
        hits = list(re.finditer(re.escape(term), text))
        if hits:
            results.append({'file': relative, 'term': term, 'count': len(hits),
                'snippets': [{'char_offset': m.start(),
                    'text': text[max(0,m.start()-220):m.end()+420]}
                    for m in hits[:2]]})
(OUT / '1688-static-evidence.json').write_text(
    json.dumps(results, ensure_ascii=False, indent=2), encoding='utf-8')
print('local evidence records:', len(results))
