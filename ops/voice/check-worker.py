"""Test the private socket with the synthetic Russian fixture, without printing a transcript."""
import argparse
from io import BytesIO
from pathlib import Path
import socket
import sys
import time
import wave

def query(address,pcm,*,size=None):
    with socket.socket(socket.AF_UNIX,socket.SOCK_STREAM) as peer:
        peer.settimeout(35)
        peer.connect(str(address))
        peer.sendall((len(pcm) if size is None else size).to_bytes(4,"big")+pcm)
        peer.shutdown(socket.SHUT_WR)
        with peer.makefile("rb") as stream:
            count=stream.read(4)
            if not count:
                return None
            expected=int.from_bytes(count,"big")
            assert len(count)==4 and expected<=32768
            answer=stream.read(expected)
            assert len(answer)==expected
            return answer.decode("utf-8").lower()

def check(address, sample, long):
    with wave.open(BytesIO(sample),"rb") as wav:
        assert wav.getparams()[:3]==(1,2,16000)
        raw=wav.readframes(wav.getnframes())
        assert 32000<=len(raw)<=320000
    for invalid in [0,6399,6401,2880002]:
        assert query(address,b"",size=invalid) is None
    assert query(address,b"\0"*6400,size=6402) is None
    for seconds in ((0,90) if long else (0,)):
        audio=raw if not seconds else (raw*(seconds*32000//len(raw)+1))[:seconds*32000]
        start=time.monotonic()
        result=query(address,audio)
        elapsed=time.monotonic()-start
        assert result and "бабуш" in result and "книг" in result and "мор" in result
        if seconds: assert result.count("бабуш")>=8
        print("Synthetic RU",round(len(audio)/32000,2),"s, elapsed",round(elapsed,2),"s, chars",len(result))

if __name__=="__main__":
    cli=argparse.ArgumentParser()
    cli.add_argument("--socket",type=Path,default=Path("/run/dopustim-dictation/speech.sock"))
    cli.add_argument("--long",action="store_true")
    args=cli.parse_args()
    check(args.socket,sys.stdin.buffer.read(350000),args.long)
