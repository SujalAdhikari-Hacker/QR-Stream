#!/usr/bin/env python3
"""Integration test for the /feedback long-poll channel in serve.py.
Run: python tests/test_feedback.py
"""
import http.server
import json
import os
import sys
import threading
import time
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import serve  # noqa: E402


def main():
    httpd = http.server.ThreadingHTTPServer(('127.0.0.1', 0), serve.Handler)
    httpd.daemon_threads = True
    port = httpd.server_address[1]
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    base = f'http://127.0.0.1:{port}'
    checks = []

    def check(name, cond):
        checks.append((name, bool(cond)))
        if not cond:
            print('  FAIL ' + name)
        else:
            print('  ok   ' + name)

    def post(payload):
        req = urllib.request.Request(
            base + '/feedback',
            data=json.dumps(payload).encode(),
            headers={'Content-Type': 'application/json'},
            method='POST',
        )
        with urllib.request.urlopen(req, timeout=5) as r:
            return r.status

    def get(query):
        with urllib.request.urlopen(base + '/feedback' + query, timeout=5) as r:
            return json.loads(r.read().decode())

    try:
        sid = 'A1B2C3D4'
        check('POST feedback returns 204', post({'session': sid, 'roundIndex': 0, 'miss': [1, 2]}) == 204)
        first = get('?session=' + sid)
        check('GET returns payload and revision 1', first.get('rev') == 1 and first.get('roundIndex') == 0)

        # Long-poll must block until the next POST arrives, then return promptly.
        result = {}

        def waiter():
            t0 = time.monotonic()
            result['fb'] = get(f'?session={sid}&since=1&wait=1500')
            result['dt'] = time.monotonic() - t0

        t = threading.Thread(target=waiter)
        t.start()
        time.sleep(0.25)
        check('long-poll is still waiting before new feedback', t.is_alive())
        post({'session': sid, 'roundIndex': 1, 'miss': []})
        t.join(timeout=2)
        check('new POST wakes long-poll with revision 2',
              not t.is_alive() and result.get('fb', {}).get('rev') == 2 and result.get('fb', {}).get('roundIndex') == 1)
        check('long-poll wakes well before timeout', 0.20 <= result.get('dt', 99) < 1.0)

        # A long-poll with no new data returns after its wait budget.
        t0 = time.monotonic()
        same = get(f'?session={sid}&since=2&wait=200')
        dt = time.monotonic() - t0
        check('timed-out long-poll returns latest payload', same.get('rev') == 2 and 0.15 <= dt < 1.0)

        # Other sessions must not leak into a session-scoped poll.
        other = get('?session=DEADBEEF&since=0&wait=0')
        check('unknown session returns empty object', other == {})

        # Revision counter resets safely after TTL prune.
        serve.FEEDBACK[sid]['ts'] = time.time() - serve.FEEDBACK_TTL - 1
        with serve.FEEDBACK_COND:
            serve.prune_feedback()
        check('stale sessions prune both payload and revision',
              sid not in serve.FEEDBACK and sid not in serve.FEEDBACK_REV)
    finally:
        httpd.shutdown()
        httpd.server_close()

    failed = [n for n, ok in checks if not ok]
    print(f'\n{len(checks) - len(failed)}/{len(checks)} feedback checks passed')
    return 1 if failed else 0


if __name__ == '__main__':
    sys.exit(main())
