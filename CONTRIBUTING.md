# Contributing to Boxy

Thanks for trying Boxy and taking the time to help make it better.

Boxy is a personal fork of [n8n Werk](https://github.com/n8n-io/werk). It is not made or supported by n8n.

## Reporting issues

To report a bug or suggest an improvement, [open an issue](https://github.com/bernajaber/boxy/issues/new):

- **Bugs and rough edges:** Tell us what broke, what you expected to happen, and how to reproduce it. Including your OS version, Boxy version, and a screenshot or screen recording helps a lot.
- **Ideas and feature requests:** Describe what you were trying to do and what got in your way. Concrete workflow examples are more useful than specs.
- **Model or provider issues:** Mention which provider and model you were using when you hit the problem.

Before opening a new issue, do a quick search in [open issues](https://github.com/bernajaber/boxy/issues) and add a comment or thumbs-up if someone already reported it.

## Pull requests

Make each change on its own branch and open a pull request against `main`. Run the main checks first:

```sh
pnpm lint
pnpm typecheck
pnpm test
```
