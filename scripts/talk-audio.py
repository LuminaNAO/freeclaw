"""Own the local PipeWire module and scratch directory for the lifetime of the gateway pipe."""
import json
import os
import re
import selectors
import signal
import subprocess
import sys
import tempfile


def terminate(*_):
    raise SystemExit


def defaults():
    metadata = subprocess.check_output(['pw-metadata', '-n', 'default'], text=True)
    for kind in ('source', 'sink'):
        match = re.search(r"key:'default\.audio\." + kind + r"' value:'(.*?)' type:", metadata)
        if not match or not json.loads(match[1]).get('name'):
            raise RuntimeError('No default ' + kind)


# pw-cli loads modules into its own client, not into the user's daemon. Its
# nodes vanish even on SIGKILL. Never set default metadata or allow a fallback.
with tempfile.TemporaryDirectory(prefix='talk-', dir=sys.argv[1]) as root:
    signal.signal(signal.SIGTERM, terminate)
    print(root, flush=True)
    if not sys.stdin.readline():
        sys.exit()
    defaults()
    name = os.path.basename(root)
    with subprocess.Popen(['stdbuf', '-oL', 'pw-cli'], stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True) as module:
        try:
            module.stdin.write('load-module libpipewire-module-echo-cancel { '
                               'library.name = aec/libspa-aec-webrtc audio.channels = 1 audio.position = [ MONO ] '
                               f'source.props = {{ node.name = {name}_in priority.session = 0 }} '
                               f'sink.props = {{ node.name = {name}_out priority.session = 0 }} }}\n')
            module.stdin.flush()
            with selectors.DefaultSelector() as poll:
                poll.register(sys.stdin, selectors.EVENT_READ)
                poll.register(module.stdout, selectors.EVENT_READ)
                ports = set()
                rest = b''
                while True:
                    for key, _ in poll.select():
                        if key.fileobj is sys.stdin:
                            sys.exit()
                        chunk = os.read(module.stdout.fileno(), 8192)
                        if not chunk:
                            sys.exit(1)
                        *lines, rest = (rest + chunk).split(b'\n')
                        for line in lines:
                            if b'Could not load module' in line:
                                sys.exit(1)
                            if b'@module:' in line:
                                ports.add('loaded')
                            for port in ('in:capture', 'out:playback'):
                                if f'object.path = "{name}_{port}_'.encode() in line:
                                    ports.add(port)
                            if len(ports) == 3:
                                print('ready', flush=True)
                                ports.add('ready')
        finally:
            module.kill()
