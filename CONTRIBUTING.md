# Contributing

Ideas, bug reports and pull requests are welcome. This is a small project kept up alongside other work, so:

- Changes are picked by how well they fit. A pull request may be declined, or wait a long time, and there's no promised review time.
- Before a large change, open an issue first, so no one spends time on something that won't be taken.
- If you'd like it to go a different way, forking is fine: that's what the license is for.

## Running it and the tests

Node 22.18 or later:

```sh
npm ci
npm run build
npm start          # the page on http://localhost:8505/
npm test
npm run typecheck
```

`npm run dev:web` serves the page with live reload, against a collector running with `npm start`.

## House rules

- **No real locations or addresses.** Examples, tests, screenshots and docs use public landmarks (the tests use Greenwich) and documentation addresses (`192.0.2.x`), never a real station's position or IP. Screenshots come from the demo stations.
- **Readable for everyone, colour blind included.** Marks and edges have a contrast of 3:1 or more against what's behind them, and colour is never the only cue: a label, a pattern or a shape goes with it. Light and dark themes are each chosen, not flipped.
- **Read-only and local.** It never writes to the receiver, sends nothing anywhere, and the page loads nothing from the internet.
- **Works with any receiver,** whatever network, if any, it feeds.

## Sign-off

Sign off your commits (`git commit -s`), to certify the [Developer Certificate of Origin](https://developercertificate.org/): that you wrote the change, or have the right to submit it under the project's license. By the Apache License 2.0 (section 5), what you contribute is licensed under it too.
