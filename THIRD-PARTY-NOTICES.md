# Third-party notices

`pi-compagnon` is a mix of three MIT-licensed projects, adapted for pi. The MIT
License requires that their copyright notices and permission notices travel with
copies and substantial portions of the adapted work.

| Source | Repository | License | Copyright |
|---|---|---|---|
| vibe-wise | https://github.com/nykooi1/vibe-wise | MIT | Copyright (c) 2026 Noah Kim |
| socratiskill | https://github.com/VicBa2000/socratiskill | MIT | Copyright (c) 2026 Victor Barrantes |
| learn-with-claude | https://github.com/babakhalid/learn-with-claude | MIT | Copyright (c) 2026 Khalid Baba |

What is adapted from each source:

- **vibe-wise** — the learning behavior and checkpoints, the onboarding flow, and
  the `.compagnon/` learner state. Ported in this version as
  `skills/compagnon/SKILL.md`, `behavior.md`, `onboarding.md` and
  `state-templates.md`, adapted to pi tools, pi questions, and a skill-only package.
- **socratiskill** — the autonomy dial and the mechanical gate. Not ported yet;
  planned for a later phase.
- **learn-with-claude** — the SM-2 deck (`mcp/store.js` ported as
  `extensions/deck.ts`), the dashboard server and page (`mcp/dashboard.js`/
  `dashboard.html` adapted as `extensions/server.ts` and
  `dashboard/dashboard.html`), and non-blocking parallel review.

---

## vibe-wise

https://github.com/nykooi1/vibe-wise

```text
MIT License

Copyright (c) 2026 Noah Kim

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## socratiskill

https://github.com/VicBa2000/socratiskill

```text
MIT License

Copyright (c) 2026 Victor Barrantes

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## learn-with-claude

https://github.com/babakhalid/learn-with-claude

```text
MIT License

Copyright (c) 2026 Khalid Baba

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
