"""Download and verify the multilingual model once. No network on inference."""
import hashlib
from pathlib import Path
from urllib.request import urlopen

REVISION = "ebe41f70d5b6dfa9166e2c581c45c9c0cfc57b66"
BASE = f"https://huggingface.co/Systran/faster-whisper-base/resolve/{REVISION}/"
FILES = {
    "config.json": "56a6d8110d311f19c8f0471e562832c7527f146b567275bfca59fcf7c184da9a",
    "vocabulary.txt": "34ce3fe1c5041027b3f8d42912270993f986dbc4bb34cf27f951e34a1e453913",
    "tokenizer.json": "fb7b63191e9bb045082c79fd742a3106a12c99513ab30df4a0d47fa6cb6fd0ab",
    "model.bin": "d01c3014881c9c6f3133c182f3d2887eb6ca1c789a7538c5c007196857a0a6a9",
}
MODEL = Path(__file__).resolve().parents[2] / "work/models/whisper-base"


def digest(path):
    with path.open("rb") as data:
        return hashlib.file_digest(data, "sha256").hexdigest()


if __name__ == "__main__":
    MODEL.mkdir(parents=True, exist_ok=True)
    for name, expected in FILES.items():
        target = MODEL / name
        if not target.exists() or digest(target) != expected:
            temp = MODEL / (name + ".part")
            with urlopen(BASE + name, timeout=90) as response, temp.open("wb") as output:
                while chunk := response.read(1024 * 1024):
                    output.write(chunk)
            if digest(temp) != expected:
                raise RuntimeError("Model file failed verification: " + name)
            temp.replace(target)
        print("Verified", name)
