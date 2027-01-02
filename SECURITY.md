# Security Policy

## What is protected

Artificial Persona Local is made for one person on one computer.

- **Protected:** one persona's data from an app that only has another persona's MCP token; all data from websites in your browser, from other computers, and from other accounts on the same computer.
- **Not protected:** your personas from programs that run under your own account with access to your files. They can open the data folder directly. See "What personas do not protect against" in the [README](README.md).

### Windows

On macOS and Linux, Local creates its data folder so that only your account can open it. Windows has no such setting for a program to pass along: a folder gets the permissions of the folder it is in. The default, `.artificial-persona-local` in your user folder, is closed to other accounts because your user folder is. A folder you choose with `AP_LOCAL_DATA_DIR` or `--data-dir`, such as `D:\ap-data`, may be open to everyone who uses the computer. Close it yourself in Command Prompt:

```bat
icacls "D:\ap-data" /inheritance:r /grant:r "%USERNAME%:(OI)(CI)F"
```

## Reporting a Vulnerability

If you discover a security issue in Artificial Persona Local (such as path traversal, cross-persona data leakage, DNS rebinding bypass, or CSRF/XSS in the local UI), please **do not** open a public GitHub issue.

Instead, email **contact@artificialpersona.org** with the subject **"Security report — artificial-persona-local"** and include:

- Steps to reproduce or a minimal proof of concept
- The version of Node.js and `@artificial-persona/local` you tested
- Any suggested fix if you have one

We will acknowledge your report promptly and coordinate a fix before public disclosure.
