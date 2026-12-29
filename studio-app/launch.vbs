Option Explicit

Dim fso, shell, scriptDir, appDir, serverScript, nodeExe, edge1, edge2, chrome1, browserExe, url, i

Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
appDir = fso.GetParentFolderName(scriptDir)
serverScript = fso.BuildPath(scriptDir, "server.mjs")
url = "http://localhost:3456"

Function IsServerReady()
    On Error Resume Next
    Dim http
    Set http = CreateObject("MSXML2.ServerXMLHTTP.6.0")
    http.setTimeouts 300, 300, 300, 500
    http.Open "GET", "http://127.0.0.1:3456/api/status", False
    http.Send
    If Err.Number = 0 And http.Status = 200 Then
        IsServerReady = True
    Else
        IsServerReady = False
    End If
    Err.Clear
    On Error GoTo 0
End Function

If Not fso.FileExists(serverScript) Then
    MsgBox "Impossible de trouver studio-app\server.mjs dans :" & vbCrLf & appDir, vbCritical, "Viral Studio Hub"
    WScript.Quit 1
End If

If Not IsServerReady() Then
    nodeExe = "C:\Program Files\nodejs\node.exe"
    If Not fso.FileExists(nodeExe) Then nodeExe = "node.exe"

    shell.CurrentDirectory = appDir
    shell.Run """" & nodeExe & """ """ & serverScript & """", 0, False

    For i = 1 To 30
        WScript.Sleep 200
        If IsServerReady() Then Exit For
    Next
End If

edge1 = "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
edge2 = "C:\Program Files\Microsoft\Edge\Application\msedge.exe"
chrome1 = "C:\Program Files\Google\Chrome\Application\chrome.exe"

browserExe = ""
If fso.FileExists(edge1) Then
    browserExe = edge1
ElseIf fso.FileExists(edge2) Then
    browserExe = edge2
ElseIf fso.FileExists(chrome1) Then
    browserExe = chrome1
End If

If browserExe <> "" Then
    shell.Run """" & browserExe & """ --app=" & url & " --window-size=1420,900", 1, False
Else
    shell.Run url, 1, False
End If
