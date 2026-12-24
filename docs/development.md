# Development

[中文](./development.zh.md) · [Documentation](./README.md)


## DSH host compatibility and peer-range policy

- Development uses DSH `0.3.0-rc.1`, Cordis `4.2.0`, Schemastery `3.20.0`, and React `19.3.1`. Use Node 24.22.3 or later in the 24.x line and `pnpm@10.26.2`.
- The minimum DSH version remains `0.2.0-rc.2`. All five DSH peers share this range.
  ```
  >=0.2.0-rc.2 || >=0.2.1-0 || >=0.2.2-0 || >=0.2.3-0 || >=0.3.0-0
  ```
- **Host bundle metadata**: `package.json` declares `dsh.bundle.patch` pointing to `cordis.patch.yml` (Node half self-activation) and `dsh.client` (`platform: "web"`, injecting `@deepseek-ai/dsh-client-ui-renderer`, `@deepseek-ai/dsh-client-ui-settings`, and `@deepseek-ai/dsh-client-locale`).

## Build

```sh
pnpm install        # install dependencies (CI uses: pnpm install --frozen-lockfile)
pnpm build          # Rebuild lib/ from source
pnpm test           # Rebuild lib-test/ and run the compiled specs
```
```
