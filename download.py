from pathlib import Path
import json,hashlib,urllib.request
root=Path(__file__).resolve().parent
out=root/'packages'
out.mkdir(exist_ok=True)
for p in json.loads((root/'plugins.json').read_bytes()):
    url=p['url']
    if not url.startswith('https://registry.npmjs.org/'): raise ValueError(url)
    file=out/url.split('/')[-1]
    data=file.read_bytes() if file.exists() else urllib.request.urlopen(url,timeout=90).read()
    if hashlib.sha256(data).hexdigest()!=p['sha256']:
        raise SystemExit('Checksum mismatch: '+file.name)
    if not file.exists(): file.write_bytes(data)
    print('OK',file.name)
