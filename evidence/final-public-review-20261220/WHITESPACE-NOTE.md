# Retained evidence copies

These copies preserve the result content of the indicated local commands. Where indicated, trailing whitespace and extra final blank lines were normalized for Git; temporary paths and synthetic identifiers remain. The original raw files remain in the isolated `/tmp` test directories. No outcome was changed.

| File | Raw SHA-256 | Published-copy SHA-256 |
| --- | --- | --- |
| `syntax.txt` | `3961fe0b717270b617825a7c1bf2b59c45080e9b9e26f0a7e514f6dc6c5906b9` | `0179c91a1106926626b37b358dfc07677d89831a070a72d2f7adb9eca83b6af7` |
| `sam-response.json` | `eeb8ebb7c6d75902f5c8af47d15a7122b4744cd4eba43479406cd4d13ea3cd37` | `9722b831056967d6fd8c8b5cebc60825a50cf6807d236ab3db773f06f2bd7d38` |
| `sam-invoke.txt` | `9eaca9014f3f70600e80a330485d58a10ecdcdb1ed5954127a3f26e8d10fd343` | `2f14a16c4d39fd63c1d76b8459e7f410f1a9f3164d795f73c724f3f952c15ebf` |

The published `sam-runtime-build.txt` also redacts a public package-maintainer email from an npm deprecation warning. Pre-redaction published-copy SHA-256: `e1e742b6d49cc3f54fefe9ae6dd855487bc68aaa87ff2dac716d00a9815aa40d`; after redaction: `bbc961a2724238fb7c2a38073e84e71881030054955d4a24d5e2eb120415ca49`. The deprecation warning and build outcome remain intact. The runtime lockfile preserves npm’s original public deprecation metadata, including that maintainer contact.
