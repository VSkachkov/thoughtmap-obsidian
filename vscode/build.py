"""Builds thoughtmap-<version>.vsix. Needs only Python: python build.py
The map itself is ../main.js and ../styles.css, used unchanged."""
import json, zipfile, pathlib, html
here = pathlib.Path(__file__).resolve().parent
pkg = json.loads((here / 'package.json').read_text('utf-8'))
media = here / 'media'; media.mkdir(exist_ok=True)
main = (here.parent / 'main.js').read_text('utf-8')
(media / 'thoughtmap.js').write_text('(function (require, module, exports) {\n' + main + '\n})(TM.require, TM.module, TM.module.exports);\n', 'utf-8', newline='\n')
(media / 'thoughtmap.css').write_text((here.parent / 'styles.css').read_text('utf-8'), 'utf-8', newline='\n')
for f in ('shim.js', 'boot.js', 'base.css', 'viewonly.css'):
    (media / f).write_text((here / 'src' / f).read_text('utf-8'), 'utf-8', newline='\n')
types = '<?xml version="1.0" encoding="utf-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' + ''.join(
    f'<Default Extension=".{e}" ContentType="{t}"/>' for e, t in [('json', 'application/json'), ('js', 'application/javascript'), ('css', 'text/css'), ('md', 'text/markdown'), ('vsixmanifest', 'text/xml')]) + '</Types>'
manifest = f'''<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">
<Metadata><Identity Language="en-US" Id="{pkg['name']}" Version="{pkg['version']}" Publisher="{pkg['publisher']}"/>
<DisplayName>{html.escape(pkg['displayName'])}</DisplayName><Description xml:space="preserve">{html.escape(pkg['description'])}</Description>
<Tags>markdown,notes</Tags><Categories>{','.join(pkg['categories'])}</Categories><GalleryFlags>Public</GalleryFlags>
<Properties><Property Id="Microsoft.VisualStudio.Code.Engine" Value="{pkg['engines']['vscode']}"/>
<Property Id="Microsoft.VisualStudio.Code.ExtensionDependencies" Value=""/><Property Id="Microsoft.VisualStudio.Code.ExtensionPack" Value=""/>
<Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="{','.join(pkg['extensionKind'])}"/></Properties></Metadata>
<Installation><InstallationTarget Id="Microsoft.VisualStudio.Code"/></Installation><Dependencies/>
<Assets><Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true"/>
<Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true"/></Assets>
</PackageManifest>'''
out = here / f"{pkg['name']}-{pkg['version']}.vsix"
with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as z:
    z.writestr('extension.vsixmanifest', manifest)
    z.writestr('[Content_Types].xml', types)
    for f in ['package.json', 'extension.js', 'README.md'] + sorted('media/' + p.name for p in media.iterdir()):
        z.write(here / f, 'extension/' + f)
print(out.name, out.stat().st_size // 1024, 'KB')
