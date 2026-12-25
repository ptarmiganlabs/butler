# API documentation

`butler-api.json`, `butler-api.yaml` and `butler-api.html` are built from Butler itself. CI builds them on every push to
master, and commits them when they changed. To build them here, from the root of the repository:

```bash
npm ci
bash ./scripts/build-api-docs.sh
```
