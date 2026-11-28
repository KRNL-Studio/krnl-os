"""Extract regular release files without trusting archive paths, links or modes."""
import shutil
import sys
import tarfile
from pathlib import Path


def unpack(archive, directory):
    with tarfile.open(archive, "r:") as bundle:
        for member in bundle:
            relative = Path(member.name)
            if relative.is_absolute() or ".." in relative.parts:
                raise ValueError(f"Invalid release path: {member.name!r}")
            target = directory / relative
            if member.isdir():
                target.mkdir(parents=True, exist_ok=True)
            elif member.isfile():
                target.parent.mkdir(parents=True, exist_ok=True)
                with bundle.extractfile(member) as source, target.open("xb") as output:
                    shutil.copyfileobj(source, output)
            else:
                raise ValueError(f"Invalid release member: {member.name!r}")


if __name__ == "__main__":
    unpack(Path(sys.argv[1]), Path(sys.argv[2]))
