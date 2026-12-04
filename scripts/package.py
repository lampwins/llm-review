"""Build the installable VS Code extension using the Python standard library."""

import json
from pathlib import Path
from tempfile import TemporaryDirectory
from xml.etree import ElementTree as ET
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo


ROOT = Path(__file__).resolve().parents[1]


def xml_bytes(element):
    return ET.tostring(element, encoding="utf-8", xml_declaration=True)


def listing_assets(package):
    return {
        "Microsoft.VisualStudio.Code.Manifest": "package.json",
        "Microsoft.VisualStudio.Services.Content.Details": "README.md",
        "Microsoft.VisualStudio.Services.Content.License": "license.txt",
        "Microsoft.VisualStudio.Services.Icons.Default": package["icon"],
    }


def vsix_manifest(package):
    root = ET.Element("PackageManifest", {
        "Version": "2.0.0", "xmlns": "http://schemas.microsoft.com/developer/vsx-schema/2011",
    })
    metadata = ET.SubElement(root, "Metadata")
    ET.SubElement(metadata, "Identity", Language="en-US", Id=package["name"],
                  Version=package["version"], Publisher=package["publisher"])
    ET.SubElement(metadata, "DisplayName").text = package["displayName"]
    ET.SubElement(metadata, "Description", {"xml:space": "preserve"}).text = package["description"]
    ET.SubElement(metadata, "Tags").text = ",".join(package["keywords"])
    ET.SubElement(metadata, "Categories").text = ",".join(package.get("categories", []))
    ET.SubElement(metadata, "GalleryFlags").text = "Public"
    properties = ET.SubElement(metadata, "Properties")
    repository = package["repository"]["url"].removeprefix("git+")
    for name, value in {
        "Code.Engine": package["engines"]["vscode"],
        "Code.ExtensionKind": ",".join(package.get("extensionKind", ["workspace"])),
        "Code.ExecutesCode": "true",
        "Services.Links.Source": repository,
        "Services.Links.Getstarted": repository,
        "Services.Links.GitHub": repository,
        "Services.Links.Support": package["bugs"]["url"],
        "Services.Links.Learn": package["homepage"],
        "Services.GitHubFlavoredMarkdown": "true",
        "Services.Content.Pricing": "Free",
    }.items():
        ET.SubElement(properties, "Property", Id="Microsoft.VisualStudio." + name, Value=value)
    ET.SubElement(metadata, "License").text = "extension/license.txt"
    ET.SubElement(metadata, "Icon").text = "extension/" + package["icon"]
    install = ET.SubElement(root, "Installation")
    ET.SubElement(install, "InstallationTarget", Id="Microsoft.VisualStudio.Code")
    ET.SubElement(root, "Dependencies")
    assets = ET.SubElement(root, "Assets")
    for asset, path in listing_assets(package).items():
        ET.SubElement(assets, "Asset", Type=asset, Path="extension/" + path, Addressable="true")
    return xml_bytes(root)


def content_types():
    root = ET.Element("Types", xmlns="http://schemas.openxmlformats.org/package/2006/content-types")
    for extension, mime in {
        "js": "text/javascript", "json": "application/json",
        "md": "text/markdown", "png": "image/png", "txt": "text/plain", "vsixmanifest": "text/xml",
    }.items():
        ET.SubElement(root, "Default", Extension=extension, ContentType=mime)
    return xml_bytes(root)


def build():
    package = json.loads((ROOT / "package.json").read_bytes())
    entries = {
        "[Content_Types].xml": content_types(),
        "extension.vsixmanifest": vsix_manifest(package),
    }
    for pattern in ["package.json", *package["files"]]:
        files = sorted(ROOT.glob(pattern))
        if not files:
            raise ValueError(f"Missing package input: {pattern}")
        for path in files:
            entries["extension/" + path.relative_to(ROOT).as_posix()] = path.read_bytes()
    for required in [package["main"], *listing_assets(package).values()]:
        if "extension/" + Path(required).as_posix() not in entries:
            raise ValueError(f"Missing extension file: {required}")

    artifact = ROOT / "dist" / f'{package["name"]}-{package["version"]}.vsix'
    artifact.parent.mkdir(exist_ok=True)
    with TemporaryDirectory(dir=artifact.parent) as directory:
        temporary = Path(directory) / artifact.name
        with ZipFile(temporary, "w") as archive:
            for name, data in sorted(entries.items()):
                # ZipInfo defaults to a fixed timestamp. Pin Unix permissions on every OS.
                item = ZipInfo(name)
                item.create_system = 3
                item.external_attr = (0o100755 if name.startswith("extension/bin/") else 0o100644) << 16
                archive.writestr(item, data, compress_type=ZIP_DEFLATED)
        temporary.replace(artifact)
    print(artifact)


if __name__ == "__main__":
    build()
