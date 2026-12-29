using System;
using System.Diagnostics;
using System.IO;
using System.Net.Sockets;
using System.Threading;
using System.Windows.Forms;

internal static class ViralStudioLauncher
{
    private const int Port = 3456;
    private const string Url = "http://localhost:3456";

    private static bool IsServerListening()
    {
        try
        {
            using (var client = new TcpClient())
            {
                var result = client.BeginConnect("127.0.0.1", Port, null, null);
                bool ok = result.AsyncWaitHandle.WaitOne(TimeSpan.FromMilliseconds(220));
                if (!ok) return false;
                client.EndConnect(result);
                return true;
            }
        }
        catch
        {
            return false;
        }
    }

    private static string FindEdgeOrChrome()
    {
        string[] candidates = new[]
        {
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), @"Microsoft\Edge\Application\msedge.exe"),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"Microsoft\Edge\Application\msedge.exe"),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"Google\Chrome\Application\chrome.exe"),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), @"Google\Chrome\Application\chrome.exe"),
        };
        foreach (string p in candidates)
        {
            if (File.Exists(p)) return p;
        }
        return null;
    }

    [STAThread]
    private static void Main()
    {
        string appDir = AppDomain.CurrentDomain.BaseDirectory;
        string serverScript = Path.Combine(appDir, @"studio-app\server.mjs");

        if (!File.Exists(serverScript))
        {
            MessageBox.Show(
                "Impossible de trouver studio-app\\server.mjs dans :\n" + appDir,
                "Viral Studio Hub",
                MessageBoxButtons.OK,
                MessageBoxIcon.Error
            );
            return;
        }

        if (!IsServerListening())
        {
            try
            {
                var psi = new ProcessStartInfo
                {
                    FileName = "node",
                    Arguments = "\"" + serverScript + "\"",
                    WorkingDirectory = appDir,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    WindowStyle = ProcessWindowStyle.Hidden
                };
                Process.Start(psi);
            }
            catch (Exception ex)
            {
                MessageBox.Show(
                    "Node.js est requis pour lancer Viral Studio Hub.\n\nDétail : " + ex.Message,
                    "Viral Studio Hub",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error
                );
                return;
            }

            // Wait up to 6 seconds for local server to bind port 3456
            for (int i = 0; i < 40; i++)
            {
                if (IsServerListening()) break;
                Thread.Sleep(150);
            }
        }

        string appBrowser = FindEdgeOrChrome();
        if (!string.IsNullOrEmpty(appBrowser))
        {
            Process.Start(new ProcessStartInfo
            {
                FileName = appBrowser,
                Arguments = "--app=" + Url + " --window-size=1420,900",
                UseShellExecute = false
            });
        }
        else
        {
            Process.Start(new ProcessStartInfo
            {
                FileName = Url,
                UseShellExecute = true
            });
        }
    }
}
