"""Russian speech worker. Accept only length-prefixed 16 kHz PCM over a private Unix socket."""
import argparse
import os
from pathlib import Path
import socket
import socketserver
import stat
import sys

# In the packaged, isolated service, use only the verified, root-owned wheels.
if sys.flags.isolated:
    sys.path.insert(0, str(Path(__file__).resolve().parent / "lib"))

import numpy as np
import sherpa_onnx

RATE = 16000
MAX_SECONDS = 90
MAX_REPLY = 32 * 1024


def recognizer(directory):
    return sherpa_onnx.OfflineRecognizer.from_transducer(
        tokens=str(directory / "tokens.txt"),
        encoder=str(directory / "encoder.int8.onnx"),
        decoder=str(directory / "decoder.int8.onnx"),
        joiner=str(directory / "joiner.int8.onnx"),
        num_threads=1, sample_rate=RATE, feature_dim=80,
        decoding_method="greedy_search", provider="cpu",
    )


def chunks(audio):
    """Bound attention memory. Cut at a short low-energy interval where possible."""
    while len(audio) > 20 * RATE:
        start = 13 * RATE
        frames = audio[start:19 * RATE].reshape(-1, RATE // 5)
        boundary = start + int(np.argmin(np.mean(frames ** 2, axis=1))) * (RATE // 5) + RATE // 10
        yield audio[:boundary]
        audio = audio[boundary:]
    yield audio


def transcribe(engine, pcm):
    # This process has no access to the site database, user IDs, form answers or e-mail.
    samples = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768
    fragments = []
    for part in chunks(samples):
        stream = engine.create_stream()
        stream.accept_waveform(RATE, part)
        engine.decode_stream(stream)
        if stream.result.text.strip():
            fragments.append(stream.result.text.strip())
    return " ".join(fragments)


class VoiceRequest(socketserver.StreamRequestHandler):
    timeout = 8

    def handle(self):
        size = int.from_bytes(self.rfile.read(4), "big")
        if not (RATE * 2 // 5 <= size <= MAX_SECONDS * RATE * 2) or size % 2:
            return
        pcm = self.rfile.read(size)
        if len(pcm) != size:
            return
        text = transcribe(self.server.engine, pcm)
        payload = text.encode("utf-8")
        if len(payload) <= MAX_REPLY:
            self.wfile.write(len(payload).to_bytes(4, "big") + payload)


class VoiceServer(socketserver.UnixStreamServer):
    request_queue_size = 2

    def handle_error(self, request, client_address):
        # Never log the exception payload; library errors may contain input.
        print("Dictation unavailable:", sys.exc_info()[0].__name__, file=sys.stderr)


def run(directory, address):
    if not address.is_absolute() or not address.parent.is_dir():
        raise ValueError("An absolute path in a private runtime directory is required")
    if address.is_symlink() or (address.exists() and not stat.S_ISSOCK(address.stat().st_mode)):
        raise ValueError("Refusing to overwrite an unrelated file")
    engine = recognizer(directory)
    if address.exists():
        with socket.socket(socket.AF_UNIX) as probe:
            try:
                probe.connect(str(address))
            except ConnectionRefusedError:
                address.unlink()
            else:
                raise RuntimeError("The dictation service is already running")
    os.umask(0o117)
    with VoiceServer(str(address), VoiceRequest) as server:
        server.engine = engine
        try:
            print("Ready", flush=True)
            server.serve_forever()
        finally:
            address.unlink(missing_ok=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", required=True, type=Path)
    parser.add_argument("--socket", required=True, type=Path)
    args = parser.parse_args()
    run(args.model, args.socket)
