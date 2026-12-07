CRONUS OFFLINE PACKAGE
======================

### This is 98ping's code that I am borrowing. THIS IS COMPLETELY HIS CODE WITH A FEW MODIFICATIONS BY ME!!!

Included:
- index.html (configured to skip the unavailable music archive and disable the network proxy by default)
- cronus.pak
- cronus-extra.pak
- server.py (local server with COOP/COEP headers and byte-range support)
- start.command (macOS)
- start.bat (Windows)

START ON macOS
--------------
1. Extract this ZIP.
2. Open the extracted Cronus-Offline folder in Finder.
3. Double-click start.command.
4. If macOS blocks it, open Terminal in this folder and run:
      python3 server.py
5. Open http://localhost:8000/ in your browser.

START ON WINDOWS
----------------
1. Extract this ZIP.
2. Double-click start.bat.
3. Open http://localhost:8000/ in your browser.

Keep the terminal/command window open while playing. Stop the server with Ctrl+C.

OFFLINE LIMITATIONS
-------------------
This package contains the main game and extra data packages. Music is omitted because
the original server reports cronus-music.zip as not found. The launcher defaults to
music=0 and proxy=, which disables the Cronus network proxy for game asset requests.

This does not make server-dependent features work offline: account sign-in, multiplayer,
online services, or remote content may still require internet access. No successful
offline gameplay test has been performed in this build environment.

If you want to override the defaults, append query parameters to the local URL.
