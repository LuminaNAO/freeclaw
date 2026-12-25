---
name: signal-calls
description: Set up, check or repair Signal voice calls and interactive mode (the agent answers calls, listens, talks and takes notes). Use when asked to set up calls, voice calls, interactive calls or interactive mode, or when calls are not answered or the agent stays silent in a call.
metadata: { "openclaw": { "emoji": "📞", "requires": { "config": ["channels.signal"] } } }
---

# Signal calls

Run this one command (exec with `timeout: 3600`; a first setup downloads speech software and can take several minutes, so
wait for it to end):

```bash
openclaw signal call-notes setup
```

It installs, configures and checks everything itself. Do not edit the config or install parts by hand.

Its last line is the answer:

- `Calls work...`: done. Tell the user, with what to say in a call.
- `... Next: <command>`: run that command if you may, then run the setup again. If it needs sudo or something only the user
  has (a file, a URL, a key), send the user that line and stop.

Running it again is always safe.
