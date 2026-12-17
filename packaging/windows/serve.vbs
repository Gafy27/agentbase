' Starts the agentbase server with no console window. The scheduled task runs this at logon.
' It runs `init` first (a no-op once the config exists), then `serve`, and quits with serve's exit code: the task restarts the
' server when it fails, and leaves it stopped when serve stops cleanly.
Option Explicit
Dim shell, fso, root, node, cli
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
root = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))
node = """" & root & "\runtime\node.exe"""
cli = """" & root & "\dist\cli\bin.js"""
shell.Run node & " " & cli & " init", 0, True
WScript.Quit(shell.Run(node & " " & cli & " serve", 0, True))
