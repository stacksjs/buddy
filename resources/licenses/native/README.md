# Native tool notice sources

These files preserve the upstream notice text. The catalog only supplies a local notice when the host reports a verified matching version. For other installed versions the catalog links to the upstream project.

| Local file | Verified upstream releases | SHA-256 |
| --- | --- | --- |
| `bun.txt` | [Bun 1.3.14](https://github.com/oven-sh/bun/blob/bun-v1.3.14/LICENSE.md) | `2c6160ec8fb853f7e8f97d9b249e756c9b0ac44860a68b6bf4f1b0bcbc5c3741` |
| `craft.txt` | [Craft 0.0.499](https://github.com/craft-native/craft/blob/v0.0.499/LICENSE.md), [Craft 0.0.553](https://github.com/craft-native/craft/blob/v0.0.553/LICENSE.md), [Craft 0.0.605](https://github.com/craft-native/craft/blob/v0.0.605/LICENSE.md), [Craft 0.0.614](https://github.com/craft-native/craft/blob/v0.0.614/LICENSE.md), [Craft 0.0.615](https://github.com/craft-native/craft/blob/v0.0.615/LICENSE.md), [Craft 0.0.616](https://github.com/craft-native/craft/blob/v0.0.616/LICENSE.md) | `c15be330cd4732525896e24adf6e4d029ba9ff641670b5d4998f7f437f77d5bb` |
| `den.txt` | [Den 0.2.3](https://github.com/den-shell/den/blob/v0.2.3/LICENSE.md), [Den 0.2.4](https://github.com/den-shell/den/blob/v0.2.4/LICENSE.md) | `f715c3d751115fc3583298885a212cf0a92177178f5969afbd841a3664365e1f` |

The Craft and Den pairs each have identical notice bytes. Bun’s document also identifies the libraries it links and their separate terms. When updating a bundled tool, compare its notice at the new release tag and record the version and digest alongside the catalog change.
