"""Reliably download and extract the SignSuisse pose lexicon.

This replaces the non-resumable TensorFlow Datasets download used by
``download_lexicon``.  It downloads the one large pose archive using HTTP
Range requests, so an interrupted run continues from the existing ``.part``
file.  Extraction is also resumable: a pose is skipped when its output file
and its index row already exist.
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import os
import shutil
import tarfile
import time
from pathlib import Path

import requests


ARCHIVE_URL = "https://datasets.sigma-sign-language.com/poses/holistic/signsuisse.tar"
SITEMAP_URL = "https://signsuisse.sgb-fss.ch/index.php?eID=sitemap&lang={language}&format=json"
LANGUAGES = {"de": "sgg", "fr": "ssr", "it": "slf"}
HEADERS = ["path", "spoken_language", "signed_language", "start", "end", "words", "glosses", "priority"]
CHUNK_SIZE = 4 * 1024 * 1024


def download_archive(destination: Path, retries: int = 0) -> None:
    """Download *destination* with reconnecting byte-range requests."""
    destination.parent.mkdir(parents=True, exist_ok=True)
    attempt = 0
    while retries == 0 or attempt < retries:
        attempt += 1
        offset = destination.stat().st_size if destination.exists() else 0
        headers = {"Accept-Encoding": "identity", "Cache-Control": "no-cache"}
        if offset:
            headers["Range"] = f"bytes={offset}-"
        try:
            with requests.get(ARCHIVE_URL, headers=headers, stream=True, timeout=(30, 120)) as response:
                # Never throw away a multi-gigabyte partial download. Cloudflare
                # can occasionally serve a cached 200 response despite Range;
                # keep the file and retry until it honours the range request.
                if offset and response.status_code == 200:
                    print("Server ignored the resume request; partial archive kept. Retrying shortly.")
                    time.sleep(10)
                    continue
                response.raise_for_status()
                if offset and response.status_code != 206:
                    raise RuntimeError(f"Expected HTTP 206 for resume, got {response.status_code}")
                if offset and not response.headers.get("Content-Range", "").startswith(f"bytes {offset}-"):
                    raise RuntimeError("Server returned a mismatched byte range; partial archive kept.")

                remaining = int(response.headers.get("Content-Length", 0))
                total = offset + remaining if remaining else 0
                print(f"Downloading from {offset:,}" + (f" / {total:,} bytes" if total else " bytes"))
                with destination.open("ab" if offset else "wb") as file:
                    for chunk in response.iter_content(CHUNK_SIZE):
                        if chunk:
                            file.write(chunk)
                print(f"Archive download complete: {destination} ({destination.stat().st_size:,} bytes)")
                return
        except (requests.RequestException, OSError, RuntimeError) as error:
            delay = min(60, 2 ** min(attempt, 6))
            limit = "forever" if retries == 0 else str(retries)
            print(f"Connection failed ({error}). Keeping partial file; retrying in {delay}s ({attempt}/{limit}).")
            time.sleep(delay)
    raise RuntimeError(f"The archive could not be completed after {retries} attempts. Partial file kept at {destination}")


def adopt_largest_tfds_partial(destination: Path) -> None:
    """Move the largest failed TFDS archive into our resumable location."""
    cache = Path.home() / "tensorflow_datasets" / "downloads" / "sign_suisse"
    candidates = list(cache.glob("*.tar.tmp.*/*signsuisse.tar")) if cache.exists() else []
    if not candidates:
        print("No TensorFlow Datasets partial archive was found.")
        return
    source = max(candidates, key=lambda path: path.stat().st_size)
    if destination.exists() and destination.stat().st_size >= source.stat().st_size:
        print(f"Keeping the larger existing partial archive: {destination}")
        return
    destination.parent.mkdir(parents=True, exist_ok=True)
    if destination.exists():
        destination.unlink()
    shutil.move(str(source), str(destination))
    print(f"Adopted existing partial download ({destination.stat().st_size:,} bytes).")


def load_items() -> dict[str, dict[str, str]]:
    items: dict[str, dict[str, str]] = {}
    for spoken_language, signed_language in LANGUAGES.items():
        response = requests.get(SITEMAP_URL.format(language=spoken_language), timeout=60)
        response.raise_for_status()
        for item in response.json():
            uid = item["uid"]
            filename = "ss" + hashlib.md5(("signsuisse" + uid + "isolated").encode()).hexdigest() + ".pose"
            items[filename] = {
                "uid": uid,
                "spoken_language": spoken_language,
                "signed_language": signed_language,
                "words": item["name"].replace("   ", " ").replace("  ", " "),
            }
    print(f"Found {len(items):,} lexicon items.")
    return items


def existing_paths(index_path: Path) -> set[str]:
    if not index_path.exists():
        return set()
    with index_path.open("r", encoding="utf-8", newline="") as file:
        return {row["path"] for row in csv.DictReader(file) if row.get("path")}


def make_row(item: dict[str, str], relative_path: str) -> dict[str, str]:
    row = {"path": relative_path, "spoken_language": item["spoken_language"], "signed_language": item["signed_language"],
           "start": "0", "end": "", "words": item["words"], "glosses": "", "priority": ""}
    # Preserve the original command's gloss generation when its package is available.
    try:
        from spoken_to_signed.download_lexicon import normalize_row
        normalize_row(row)
    except ImportError:
        pass
    return row


def extract_missing(archive: Path, directory: Path, items: dict[str, dict[str, str]]) -> None:
    directory.mkdir(parents=True, exist_ok=True)
    index_path = directory / "index.csv"
    has_header = index_path.exists() and index_path.stat().st_size > 0
    indexed = existing_paths(index_path)
    written = 0
    with index_path.open("a", encoding="utf-8", newline="") as index_file:
        writer = csv.DictWriter(index_file, fieldnames=HEADERS)
        if not has_header:
            writer.writeheader()
            index_file.flush()
        with tarfile.open(archive, "r|") as tar:
            for member in tar:
                filename = Path(member.name).name
                item = items.get(filename)
                if item is None or not member.isfile():
                    continue
                relative_path = f"{item['signed_language']}/{item['uid']}.pose"
                output = directory / relative_path
                if output.exists() and output.stat().st_size:
                    if relative_path not in indexed:
                        writer.writerow(make_row(item, relative_path))
                        index_file.flush()
                        indexed.add(relative_path)
                    continue
                output.parent.mkdir(parents=True, exist_ok=True)
                source = tar.extractfile(member)
                if source is None:
                    continue
                temporary = output.with_suffix(".pose.part")
                with temporary.open("wb") as target:
                    shutil.copyfileobj(source, target, CHUNK_SIZE)
                os.replace(temporary, output)
                # If an earlier interrupted run created an index row but lost
                # its pose file, recreating the pose is sufficient.
                if relative_path not in indexed:
                    writer.writerow(make_row(item, relative_path))
                    index_file.flush()
                    indexed.add(relative_path)
                written += 1
                if written % 100 == 0:
                    print(f"Extracted/indexed {written:,} new poses...")
    print(f"Finished. Added {written:,} pose files to {directory}.")


def main() -> None:
    parser = argparse.ArgumentParser(description="Resumable SignSuisse lexicon downloader")
    parser.add_argument("--directory", required=True, type=Path, help="Lexicon destination, e.g. assets")
    parser.add_argument("--archive", type=Path, help="Partial archive path (default: <directory>/signsuisse.tar.part)")
    parser.add_argument("--use-tfds-partial", action="store_true", help="Reuse the largest interrupted TensorFlow Datasets archive")
    parser.add_argument("--delete-archive", action="store_true", help="Delete the 36 GB archive after successful extraction")
    parser.add_argument("--retries", type=int, default=0, help="Retry limit; 0 (default) retries indefinitely")
    args = parser.parse_args()
    archive = args.archive or args.directory / "signsuisse.tar.part"
    if args.use_tfds_partial:
        adopt_largest_tfds_partial(archive)
    download_archive(archive, args.retries)
    extract_missing(archive, args.directory, load_items())
    if args.delete_archive:
        archive.unlink()
        print("Deleted completed archive.")


if __name__ == "__main__":
    main()
