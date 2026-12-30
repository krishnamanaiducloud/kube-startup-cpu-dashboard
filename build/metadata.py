"""Record upstream version, applied patch IDs, supplier and library SHA for the local APK."""
import hashlib
import re
import platform
import uuid
import json
from pathlib import Path


def patch_revision(path):
    """Read the Git revision from a patch pinned by Dockerfile ADD --checksum."""
    with path.open("rb") as patch:
        header = patch.readline(256)
    match = re.fullmatch(rb"From ([0-9a-f]{40}) Mon Sep 17 00:00:00 2001\r?\n", header)
    if not match:
        raise ValueError(f"Invalid Git patch header in {path.name}")
    return match.group(1).decode("ascii")


root = Path("/pkg")
version = "3.55.0_p2-r0"
library = "usr/lib/libsqlite3.so.3.55.0"
sha = hashlib.sha256((root / library).read_bytes()).hexdigest()
print("BACKPORT-SHA", sha)
if platform.machine() == "x86_64":
    assert sha == "bf1bb1295efbe2dd0408ac9eca131fc6069c799330be5f080851ffd0e52f1045", sha
source = "https://www.sqlite.org/2026/sqlite-autoconf-3550000.tar.gz"
patches = {
    "CVE-2026-152923": "3504ed01978e059f6cdc1610d91e6ce77b59cd2b",
    "CVE-2026-154741": "028c36f0c9d947aae67fe00aa37b7464c6596d7a",
    "CVE-2026-154740, CVE-2026-154742": "2e21a28e8d6f579abceae3e995797a866e83356e",
    "CVE-2026-154739": "2f98790dd224128726c92a5771334d50fbab5f3a",
    "follow recursive fts5 content table": "ef6e3bae4ef5aa837eb6a0eee60c2a570c1bfe78",
    "follow fts5 content rowid check": "f9cbbafe7690782bd10369169e0576fbdc771180",
    "follow result value no pointer": "64d79a5962b8ab0dbc77526a41efdc3002c740b6",
    "follow fts5 aux cursor eof recheck": "ba0c2b9d4a8f3a74f72b5b6ba05bfc3b711740ed",
    "token eof": patch_revision(Path(__file__).with_name("token-eof.patch")),
    "index colset": "a15b130777d681d6c5c4667282cc16cc1190ae36",
    "merge 64": "152da2a6123ffc311ffdf24a843fe0f3360a43c0",
    "index overread": "9191c5ff8636ffec6551f95038c2975f102153c0",
    "vocab uaf": "e11b6757431909b93c13ba7b7787669251cf0a35",
}
metadata = {
    "spdxVersion": "SPDX-2.3", "dataLicense": "CC0-1.0", "SPDXID": "SPDXRef-DOCUMENT",
    "name": "sqlite-libs-" + version,
    "documentNamespace": uuid.uuid5(uuid.NAMESPACE_URL, "urn:sha256:" + sha).urn,
    "creationInfo": {"created": "2026-12-23T00:00:00Z", "creators": ["Tool: sqlite-local-backport-2"]},
    "documentDescribes": ["SPDXRef-SQLiteLocal"],
    "packages": [
        {"SPDXID": "SPDXRef-SQLiteLocal", "name":"sqlite-libs", "versionInfo": version,
         "supplier": "Organization: Local downstream build", "downloadLocation": "NOASSERTION",
         "licenseDeclared": "blessing", "filesAnalyzed": False,
         "sourceInfo": "Downstream patch 2 on SQLite 3.55.0. " + ". ".join(k + " https://github.com/sqlite/sqlite/commit/" + v for k,v in patches.items()),
         "comment": library + " sha256:" + sha},
        {"SPDXID": "SPDXRef-Upstream", "name": "sqlite", "versionInfo":"3.55.0",
         "downloadLocation": source, "licenseDeclared": "blessing", "filesAnalyzed": False,
         "checksums": [{"algorithm":"SHA256","checksumValue":hashlib.sha256(Path('sqlite.tgz').read_bytes()).hexdigest()}]},
    ],
    "relationships": [{"spdxElementId":"SPDXRef-SQLiteLocal","relationshipType":"GENERATED_FROM","relatedSpdxElement":"SPDXRef-Upstream"}],
}
folder = root / "var/lib/db/sbom"
folder.mkdir(parents=True,exist_ok=True)
(folder / f"sqlite-libs-{version}.spdx.json").write_text(json.dumps(metadata, indent=2) + "\n")
