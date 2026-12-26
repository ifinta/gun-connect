# Third-Party Licenses

First-party files in this repository (`webrtc_bridge.js`, `qr_scanner_bridge.js`, `log_bridge.js`, `bundle.js`) are licensed under the Apache License, Version 2.0 (see `LICENSE`).

This repository also vendors the following third-party artifacts:

| Artifact | Upstream Project | Copyright | License |
| --- | --- | --- | --- |
| `zxing_reader.js` | [zxing-wasm](https://github.com/Sec-ant/zxing-wasm) | Copyright (c) 2023 Sec-ant and contributors | MIT License |
| `zxing_reader.wasm` | [zxing-cpp](https://github.com/zxing-cpp/zxing-cpp) | Copyright 2016–2024 ZXing-C++ authors and contributors | Apache License, Version 2.0 |
| `zxing_reader.wasm` (runtime) | [Emscripten](https://github.com/emscripten-core/emscripten) | Copyright (c) 2010–2024 Emscripten authors | MIT License / University of Illinois/NCSA Open Source License |

---

## MIT License (`zxing-wasm` / Emscripten)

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

---

## University of Illinois/NCSA Open Source License (Emscripten)

Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the "Software"), to deal with
the Software without restriction, including without limitation the rights to
use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies
of the Software, and to permit persons to whom the Software is furnished to do
so, subject to the following conditions:

- Redistributions of source code must retain the above copyright notice, this
  list of conditions and the following disclaimers.
- Redistributions in binary form must reproduce the above copyright notice,
  this list of conditions and the following disclaimers in the documentation
  and/or other materials provided with the distribution.
- Neither the names of the Emscripten authors, nor the names of its
  contributors may be used to endorse or promote products derived from this
  Software without specific prior written permission.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
CONTRIBUTORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS WITH THE
SOFTWARE.

---

## Apache License, Version 2.0 (`zxing-cpp`)

`zxing-cpp` (compiled into `zxing_reader.wasm`) is licensed under the Apache
License, Version 2.0. The full text of the Apache License, Version 2.0 is
included in the [`LICENSE`](./LICENSE) file in this repository and at
<https://www.apache.org/licenses/LICENSE-2.0>.
