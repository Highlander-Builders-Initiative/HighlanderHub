# Agent notes

Before finishing, run `npm run lint`, `npm run typecheck` and `npm test`; for pipeline changes,
`cd pipeline && PYTHON_DOTENV_DISABLED=1 python -m unittest discover -s tests -p 'test_*.py'`.

Never run paid collection (Apify, Vision, Gemini), publish data, or apply migrations against
production. Write a migration and say it needs applying.
