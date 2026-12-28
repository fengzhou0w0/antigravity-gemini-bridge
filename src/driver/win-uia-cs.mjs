// Pure C# 5 Windows UI Automation bridge for Gemini Web (Chromium browsers & optional Gemini.exe).
// Zero CDP, zero cookie scraping, zero hooks — strictly compatible with Windows PowerShell 5.1 (csc v4).

export const CS_GEMINI_WEB_UIA_SOURCE = `
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Automation;

public static class AgyGeminiWebUia {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct STARTUPINFO {
    public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;
    public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
    public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct PROCESS_INFORMATION {
    public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId;
  }
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);

  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern IntPtr CreateDesktop(string name, string dev, IntPtr mode, int flags, uint access, IntPtr sa);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern IntPtr OpenDesktop(string name, uint flags, bool inherit, uint access);
  [DllImport("user32.dll")]
  public static extern bool CloseDesktop(IntPtr hDesk);
  [DllImport("user32.dll")]
  public static extern bool SetThreadDesktop(IntPtr hDesk);
  [DllImport("user32.dll")]
  public static extern bool EnumDesktopWindows(IntPtr hDesk, EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll")]
  public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll")]
  public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")]
  public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")]
  public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")]
  public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")]
  public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")]
  public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")]
  public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("kernel32.dll")]
  public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll")]
  public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool CreateProcess(string app, string cmd, IntPtr pa, IntPtr ta, bool inh, uint fl, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
  [DllImport("kernel32.dll")]
  public static extern bool CloseHandle(IntPtr h);

  private static string Esc(string s) {
    if (s == null) return "";
    var sb = new StringBuilder(s.Length + 8);
    for (int i = 0; i < s.Length; i++) {
      char c = s[i];
      if (c == '\\\\') sb.Append("\\\\\\\\");
      else if (c == '"') sb.Append("\\\\\\"");
      else if (c == '\\r') sb.Append("\\\\r");
      else if (c == '\\n') sb.Append("\\\\n");
      else if (c == '\\t') sb.Append("\\\\t");
      else if (c < 0x20 || c > 0x7E) sb.Append("\\\\u" + ((int)c).ToString("x4"));
      else sb.Append(c);
    }
    return sb.ToString();
  }

  private static void BringToFront(IntPtr hwnd) {
    try {
      if (IsIconic(hwnd)) ShowWindow(hwnd, 9);
      IntPtr fg = GetForegroundWindow();
      uint fgPid = 0;
      uint targetPid = 0;
      uint fgTid = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out fgPid) : 0;
      uint targetTid = GetWindowThreadProcessId(hwnd, out targetPid);
      uint curTid = GetCurrentThreadId();
      bool attachedFg = false;
      bool attachedTarget = false;
      try {
        if (fgTid != 0 && fgTid != curTid) attachedFg = AttachThreadInput(curTid, fgTid, true);
        if (targetTid != 0 && targetTid != curTid) attachedTarget = AttachThreadInput(curTid, targetTid, true);
        SetForegroundWindow(hwnd);
      } finally {
        if (attachedTarget) AttachThreadInput(curTid, targetTid, false);
        if (attachedFg) AttachThreadInput(curTid, fgTid, false);
      }
    } catch {
      try { SetForegroundWindow(hwnd); } catch {}
    }
  }

  private static bool PidMatches(uint pid, int[] pids) {
    if (pids == null) return false;
    for (int i = 0; i < pids.Length; i++) {
      if ((uint)pids[i] == pid) return true;
    }
    return false;
  }

  private static IntPtr FindGeminiWindowIn(IntPtr hDesk, bool useDesk, int[] pids, out string titleOut) {
    IntPtr found = IntPtr.Zero;
    string foundTitle = "";
    EnumProc cb = delegate(IntPtr h, IntPtr l) {
      if (!IsWindowVisible(h)) return true;
      uint pid = 0;
      GetWindowThreadProcessId(h, out pid);
      if (!PidMatches(pid, pids)) return true;
      var sb = new StringBuilder(512);
      GetWindowText(h, sb, 512);
      string t = sb.ToString();
      if (t.Length > 0 && t.IndexOf("Gemini", StringComparison.OrdinalIgnoreCase) >= 0) {
        found = h;
        foundTitle = t;
        return false;
      }
      return true;
    };
    if (useDesk) EnumDesktopWindows(hDesk, cb, IntPtr.Zero);
    else EnumWindows(cb, IntPtr.Zero);
    titleOut = foundTitle;
    return found;
  }

  public static IntPtr LocateWindow(int[] pids, string bgName, out bool isBg, out IntPtr hDesk, out string titleOut) {
    isBg = false;
    hDesk = IntPtr.Zero;
    titleOut = "";
    if (pids == null || pids.Length == 0) return IntPtr.Zero;
    if (!string.IsNullOrEmpty(bgName)) {
      IntPtr bg = OpenDesktop(bgName, 0, false, 0x01FF);
      if (bg != IntPtr.Zero) {
        IntPtr hw = FindGeminiWindowIn(bg, true, pids, out titleOut);
        if (hw != IntPtr.Zero) {
          isBg = true;
          hDesk = bg;
          return hw;
        }
        CloseDesktop(bg);
      }
    }
    return FindGeminiWindowIn(IntPtr.Zero, false, pids, out titleOut);
  }

  private static AutomationElementCollection GetAll(AutomationElement root) {
    var all = root.FindAll(TreeScope.Descendants, Condition.TrueCondition);
    if (all.Count < 15) {
      Thread.Sleep(250);
      all = root.FindAll(TreeScope.Descendants, Condition.TrueCondition);
    }
    return all;
  }

  private static bool TryInvoke(AutomationElement el) {
    try {
      object p;
      if (el.TryGetCurrentPattern(InvokePattern.Pattern, out p)) {
        ((InvokePattern)p).Invoke();
        return true;
      }
    } catch {}
    return false;
  }

  private static bool TrySetValue(AutomationElement el, string text) {
    try {
      object p;
      if (el.TryGetCurrentPattern(ValuePattern.Pattern, out p)) {
        ((ValuePattern)p).SetValue(text);
        return true;
      }
    } catch {}
    return false;
  }

  private static AutomationElement FindComposer(AutomationElementCollection all) {
    if (all == null) return null;
    AutomationElement fallback = null;
    foreach (AutomationElement el in all) {
      if (el == null) continue;
      try {
        if (el.Current.ControlType != ControlType.Edit) continue;
        if (!el.Current.IsEnabled || !el.Current.IsKeyboardFocusable) continue;
        string aid = el.Current.AutomationId ?? "";
        if (aid == "RootWebArea") continue;
        string cls = (el.Current.ClassName ?? "").ToLowerInvariant();
        if (cls.IndexOf("omnibox") >= 0) continue;
        if (cls.IndexOf("ql-editor") >= 0 || cls.IndexOf("textarea") >= 0) {
          return el;
        }
        if (fallback == null) {
          string nm = (el.Current.Name ?? "").ToLowerInvariant();
          if (nm.IndexOf("gemini") >= 0 || nm.IndexOf("prompt") >= 0 || nm.IndexOf("输入提示") >= 0 || nm.IndexOf("问问") >= 0 || nm.IndexOf("描述任务") >= 0 || nm.IndexOf("ask") >= 0 || nm.IndexOf("message") >= 0) {
            fallback = el;
          }
        }
      } catch {}
    }
    return fallback;
  }

  private static AutomationElement FindButton(AutomationElementCollection all, string pattern) {
    if (all == null) return null;
    var rx = new Regex(pattern, RegexOptions.IgnoreCase);
    foreach (AutomationElement el in all) {
      if (el == null) continue;
      try {
        if (el.Current.ControlType != ControlType.Button) continue;
        if (!el.Current.IsEnabled) continue;
        string nm = Regex.Replace(el.Current.Name ?? "", "\\\\s+", " ").Trim();
        if (rx.IsMatch(nm)) return el;
      } catch {}
    }
    return null;
  }

  private static AutomationElement FindClickable(AutomationElementCollection all, string pattern) {
    if (all == null) return null;
    var rx = new Regex(pattern, RegexOptions.IgnoreCase);
    foreach (AutomationElement el in all) {
      if (el == null) continue;
      try {
        ControlType ct = el.Current.ControlType;
        if (ct != ControlType.Button && ct != ControlType.Hyperlink) continue;
        if (!el.Current.IsEnabled) continue;
        string nm = Regex.Replace(el.Current.Name ?? "", "\\\\s+", " ").Trim();
        if (rx.IsMatch(nm)) return el;
      } catch {}
    }
    return null;
  }

  private static bool EnsureTaskMode(AutomationElement root, ref AutomationElementCollection all) {
    if (all == null) return false;
    var rx = new Regex("^(任务|Tasks?|Agent)$", RegexOptions.IgnoreCase);
    foreach (AutomationElement el in all) {
      if (el == null) continue;
      try {
        if (el.Current.ControlType != ControlType.Button) continue;
        if (!el.Current.IsEnabled) continue;
        string cls = (el.Current.ClassName ?? "").ToLowerInvariant();
        if (cls.IndexOf("gem-segmented-button-action") < 0) continue;
        string nm = Regex.Replace(el.Current.Name ?? "", "\\\\s+", " ").Trim();
        if (!rx.IsMatch(nm)) continue;

        object tpObj;
        if (el.TryGetCurrentPattern(TogglePattern.Pattern, out tpObj)) {
          TogglePattern tp = (TogglePattern)tpObj;
          if (tp.Current.ToggleState != ToggleState.On) {
            tp.Toggle();
            Thread.Sleep(350);
            all = GetAll(root);
          }
          return true;
        }
        if (TryInvoke(el)) {
          Thread.Sleep(350);
          all = GetAll(root);
          return true;
        }
      } catch {}
    }
    return false;
  }

  private static string ReadActiveThreadTitle(AutomationElementCollection all) {
    if (all == null) return "";
    foreach (AutomationElement el in all) {
      if (el == null) continue;
      try {
        if (el.Current.ControlType != ControlType.Hyperlink) continue;
        string cls = el.Current.ClassName ?? "";
        if (cls.IndexOf("mdc-list-item--activated", StringComparison.OrdinalIgnoreCase) >= 0 || cls.IndexOf("is-active", StringComparison.OrdinalIgnoreCase) >= 0) {
          string nm = Regex.Replace(el.Current.Name ?? "", "\\\\s+", " ").Trim();
          if (nm.Length > 0 && nm != "New chat" && nm != "新对话" && nm != "发起新对话") return nm;
        }
      } catch {}
    }
    return "";
  }

  private static bool SelectThreadByTitle(AutomationElementCollection all, string targetTitle) {
    if (all == null || string.IsNullOrEmpty(targetTitle)) return false;
    string want = Regex.Replace(targetTitle, "\\\\s+", " ").Trim();
    if (want.Length == 0) return false;
    string cur = ReadActiveThreadTitle(all);
    if (string.Equals(cur, want, StringComparison.OrdinalIgnoreCase)) return true;
    foreach (AutomationElement el in all) {
      if (el == null) continue;
      try {
        if (el.Current.ControlType != ControlType.Hyperlink) continue;
        string cls = el.Current.ClassName ?? "";
        if (cls.IndexOf("gem-nav-list-item", StringComparison.OrdinalIgnoreCase) < 0) continue;
        string nm = Regex.Replace(el.Current.Name ?? "", "\\\\s+", " ").Trim();
        if (string.Equals(nm, want, StringComparison.OrdinalIgnoreCase)) {
          if (TryInvoke(el)) {
            Thread.Sleep(550);
            return true;
          }
        }
      } catch {}
    }
    return false;
  }

  private static void CountTurns(AutomationElementCollection all, out int userCount, out int respCount, out AutomationElement lastResp) {
    userCount = 0;
    respCount = 0;
    lastResp = null;
    if (all == null) return;
    foreach (AutomationElement el in all) {
      if (el == null) continue;
      try {
        string aid = el.Current.AutomationId ?? "";
        if (aid.StartsWith("user-query-content-", StringComparison.Ordinal)) {
          userCount++;
        } else if (aid.StartsWith("model-response-message-content", StringComparison.Ordinal)) {
          respCount++;
          lastResp = el;
        }
      } catch {}
    }
  }

  private static string DetectTakeover(AutomationElementCollection all) {
    if (all == null) return "";
    var rx = new Regex("^(Allow|Allow once|Confirm|Connect|允许|允许一次|确认|连接)", RegexOptions.IgnoreCase);
    foreach (AutomationElement el in all) {
      if (el == null) continue;
      try {
        if (el.Current.ControlType != ControlType.Button) continue;
        string cls = (el.Current.ClassName ?? "").ToLowerInvariant();
        string nm = Regex.Replace(el.Current.Name ?? "", "\\\\s+", " ").Trim();
        if (nm.Length > 0 && nm.Length < 36 && rx.IsMatch(nm) && (cls.IndexOf("mdc-button") >= 0 || cls.IndexOf("confirm") >= 0 || cls.IndexOf("allow") >= 0)) {
          return nm;
        }
      } catch {}
    }
    return "";
  }

  private static string ReadElementMarkdown(AutomationElement root) {
    if (root == null) return "";
    var sb = new StringBuilder();
    TreeWalker walker = TreeWalker.ControlViewWalker;
    ReadSubtree(walker, root, sb, 0);
    return Regex.Replace(sb.ToString(), "\\n{3,}", "\\n\\n").Trim();
  }

  private static void ReadSubtree(TreeWalker walker, AutomationElement node, StringBuilder sb, int depth) {
    if (node == null || depth > 24) return;
    AutomationElement child = null;
    try { child = walker.GetFirstChild(node); } catch { return; }
    if (child == null) {
      try {
        string nm = node.Current.Name ?? "";
        if (nm.Length > 0) sb.Append(nm);
      } catch {}
      return;
    }
    while (child != null) {
      try {
        ControlType ct = child.Current.ControlType;
        if (ct == ControlType.Button || ct == ControlType.Image) {
          child = walker.GetNextSibling(child);
          continue;
        }
        string lct = (child.Current.LocalizedControlType ?? "").Trim().ToLowerInvariant();
        bool isBlock = ct == ControlType.Text || lct == "heading" || lct == "标题" || lct == "paragraph" || lct == "段落" || lct == "list item" || lct == "列表项" || lct == "code" || lct == "代码";
        if (lct == "code" || lct == "代码") {
          var codeSb = new StringBuilder();
          ReadSubtree(walker, child, codeSb, depth + 1);
          string codeText = codeSb.ToString().Trim();
          if (codeText.IndexOf('\\n') >= 0) sb.Append("\\n\`\`\`\\n").Append(codeText).Append("\\n\`\`\`\\n");
          else if (codeText.Length > 0) sb.Append(" \`").Append(codeText).Append("\` ");
        } else if (lct == "heading" || lct == "标题") {
          sb.Append("\\n## ");
          ReadSubtree(walker, child, sb, depth + 1);
          sb.Append("\\n");
        } else if (lct == "list item" || lct == "列表项") {
          sb.Append("\\n- ");
          ReadSubtree(walker, child, sb, depth + 1);
        } else {
          ReadSubtree(walker, child, sb, depth + 1);
          if (isBlock && sb.Length > 0 && sb[sb.Length - 1] != '\\n') sb.Append("\\n");
        }
      } catch {}
      try { child = walker.GetNextSibling(child); } catch { break; }
    }
  }

  private static string RunOnDesk(IntPtr hDesk, bool isBg, Func<string> body) {
    if (!isBg) return body();
    string res = "";
    Exception err = null;
    var th = new Thread(delegate() {
      try {
        if (!SetThreadDesktop(hDesk)) {
          err = new Exception("SetThreadDesktop failed: " + Marshal.GetLastWin32Error());
          return;
        }
        res = body();
      } catch (Exception ex) { err = ex; }
    });
    th.SetApartmentState(ApartmentState.MTA);
    th.Start();
    th.Join();
    if (err != null) throw err;
    return res;
  }

  public static string Probe(int[] pids, string bgName) {
    bool isBg; IntPtr hDesk; string winTitle;
    IntPtr hwnd = LocateWindow(pids, bgName, out isBg, out hDesk, out winTitle);
    if (hwnd == IntPtr.Zero) {
      return "{\\"running\\":false,\\"hasComposer\\":false,\\"error\\":\\"Gemini Web window not found\\"}";
    }
    try {
      return RunOnDesk(hDesk, isBg, delegate() {
        var root = AutomationElement.FromHandle(hwnd);
        var all = GetAll(root);
        var composer = FindComposer(all);
        var stopBtn = FindButton(all, "(Stop response|Stop generating|停止生成|停止回复|停止回答)");
        int uc, rc; AutomationElement lastResp;
        CountTurns(all, out uc, out rc, out lastResp);
        string threadTitle = ReadActiveThreadTitle(all);
        return "{"
          + "\\"running\\":true,"
          + "\\"hasComposer\\":" + (composer != null ? "true" : "false") + ","
          + "\\"isGenerating\\":" + (stopBtn != null ? "true" : "false") + ","
          + "\\"userCount\\":" + uc + ","
          + "\\"respCount\\":" + rc + ","
          + "\\"windowTitle\\":\\"" + Esc(winTitle) + "\\","
          + "\\"threadTitle\\":\\"" + Esc(threadTitle) + "\\""
          + "}";
      });
    } catch (Exception ex) {
      return "{\\"running\\":true,\\"hasComposer\\":false,\\"error\\":\\"" + Esc(ex.Message) + "\\"}";
    } finally {
      if (hDesk != IntPtr.Zero) CloseDesktop(hDesk);
    }
  }

  public static string Dispatch(int[] pids, string bgName, string promptText, string targetThreadTitle, bool startNewChat) {
    bool isBg; IntPtr hDesk; string winTitle;
    IntPtr hwnd = LocateWindow(pids, bgName, out isBg, out hDesk, out winTitle);
    if (hwnd == IntPtr.Zero) {
      return "{\\"ok\\":false,\\"error\\":\\"DRIVER_UNAVAILABLE: Gemini Web window not found\\"}";
    }
    try {
      if (!isBg) {
        BringToFront(hwnd);
        Thread.Sleep(180);
      }
      return RunOnDesk(hDesk, isBg, delegate() {
        var root = AutomationElement.FromHandle(hwnd);
        var all = GetAll(root);
        var activeStopBtn = FindButton(all, "(Stop response|Stop generating|停止生成|停止回复|停止回答)");
        int waitAttempts = 0;
        while (activeStopBtn != null && waitAttempts < 8) {
          Thread.Sleep(500);
          all = GetAll(root);
          activeStopBtn = FindButton(all, "(Stop response|Stop generating|停止生成|停止回复|停止回答)");
          waitAttempts++;
        }
        if (activeStopBtn != null) {
          return "{\\"ok\\":false,\\"error\\":\\"WEB_GENERATING: Gemini Web is still generating a response\\"}";
        }

        if (startNewChat) {
          var newBtn = FindClickable(all, "^(New chat|新对话|发起新对话|Gemini\\\\s*[–-]\\\\s*发起新对话)$");
          if (newBtn != null) {
            TryInvoke(newBtn);
            Thread.Sleep(600);
            all = GetAll(root);
          }
        } else if (!string.IsNullOrEmpty(targetThreadTitle)) {
          if (SelectThreadByTitle(all, targetThreadTitle)) {
            all = GetAll(root);
          }
        }

        // Always switch to Task mode before dispatching
        EnsureTaskMode(root, ref all);

        int ucBefore, rcBefore; AutomationElement lr;
        ucBefore = 0;
        rcBefore = 0;
        lr = null;
        int prevUc = -1;
        int prevRc = -1;
        for (int sample = 0; sample < 6; sample++) {
          int curUc, curRc;
          AutomationElement curLr;
          CountTurns(all, out curUc, out curRc, out curLr);
          ucBefore = curUc;
          rcBefore = curRc;
          lr = curLr;
          if (curUc == prevUc && curRc == prevRc) {
            break;
          }
          prevUc = curUc;
          prevRc = curRc;
          Thread.Sleep(250);
          all = GetAll(root);
        }

        var composer = FindComposer(all);
        if (composer == null) {
          return "{\\"ok\\":false,\\"error\\":\\"UI_SELECTOR_DRIFT: composer not found\\"}";
        }
        try { composer.SetFocus(); } catch {}
        Thread.Sleep(120);

        bool setOk = TrySetValue(composer, promptText);
        if (setOk) {
          Thread.Sleep(250);
          all = GetAll(root);
        }
        var sendBtn = FindButton(all, "(Send message|Send|Submit|发送消息|发送|提交)");
        if (!setOk || sendBtn == null) {
          // Clipboard paste fallback on STA thread
          try { composer.SetFocus(); } catch {}
          Thread.Sleep(80);
          keybd_event(0x11, 0, 0, UIntPtr.Zero); // CTRL down
          keybd_event(0x41, 0, 0, UIntPtr.Zero); // A down
          keybd_event(0x41, 0, 2, UIntPtr.Zero); // A up
          keybd_event(0x11, 0, 2, UIntPtr.Zero); // CTRL up
          Thread.Sleep(50);

          var clipErr = "";
          var sta = new Thread(delegate() {
            try { System.Windows.Forms.Clipboard.SetText(promptText); } catch (Exception ex) { clipErr = ex.Message; }
          });
          sta.SetApartmentState(ApartmentState.STA);
          sta.Start();
          sta.Join();
          if (!string.IsNullOrEmpty(clipErr)) {
            return "{\\"ok\\":false,\\"error\\":\\"EXECUTION_FAILED: clipboard set failed: " + Esc(clipErr) + "\\"}";
          }
          keybd_event(0x11, 0, 0, UIntPtr.Zero); // CTRL down
          keybd_event(0x56, 0, 0, UIntPtr.Zero); // V down
          keybd_event(0x56, 0, 2, UIntPtr.Zero); // V up
          keybd_event(0x11, 0, 2, UIntPtr.Zero); // CTRL up
          Thread.Sleep(300);
          all = GetAll(root);
          sendBtn = FindButton(all, "(Send message|Send|Submit|发送消息|发送|提交)");
        }

        if (sendBtn != null) {
          TryInvoke(sendBtn);
        } else {
          keybd_event(0x0D, 0, 0, UIntPtr.Zero); // Enter
          keybd_event(0x0D, 0, 2, UIntPtr.Zero);
        }

        bool submitted = false;
        for (int attempt = 0; attempt < 5; attempt++) {
          Thread.Sleep(450);
          all = GetAll(root);
          int ucAfter, rcAfter; AutomationElement lrAfter;
          CountTurns(all, out ucAfter, out rcAfter, out lrAfter);
          var stopBtn = FindButton(all, "(Stop response|Stop generating|停止生成|停止回复|停止回答)");
          if (ucAfter > ucBefore || rcAfter > rcBefore || stopBtn != null) {
            submitted = true;
            break;
          }
        }
        if (!submitted) {
          return "{\\"ok\\":false,\\"error\\":\\"DISPATCH_NO_EFFECT: composer found but message was not submitted\\"}";
        }

        string threadTitle = ReadActiveThreadTitle(all);
        return "{"
          + "\\"ok\\":true,"
          + "\\"baselineUserCount\\":" + ucBefore + ","
          + "\\"baselineRespCount\\":" + rcBefore + ","
          + "\\"threadTitle\\":\\"" + Esc(threadTitle) + "\\""
          + "}";
      });
    } catch (Exception ex) {
      return "{\\"ok\\":false,\\"error\\":\\"" + Esc(ex.Message) + "\\"}";
    } finally {
      if (hDesk != IntPtr.Zero) CloseDesktop(hDesk);
    }
  }

  public static string ReadTurn(int[] pids, string bgName, int baselineRespCount) {
    bool isBg; IntPtr hDesk; string winTitle;
    IntPtr hwnd = LocateWindow(pids, bgName, out isBg, out hDesk, out winTitle);
    if (hwnd == IntPtr.Zero) {
      return "{\\"ok\\":false,\\"phase\\":\\"failed\\",\\"error\\":\\"DRIVER_UNAVAILABLE: Gemini Web window not found\\"}";
    }
    try {
      return RunOnDesk(hDesk, isBg, delegate() {
        var root = AutomationElement.FromHandle(hwnd);
        var all = GetAll(root);
        var stopBtn = FindButton(all, "(Stop response|Stop generating|停止生成|停止回复|停止回答)");
        int uc, rc; AutomationElement lastResp;
        CountTurns(all, out uc, out rc, out lastResp);
        string text = (rc > baselineRespCount && lastResp != null) ? ReadElementMarkdown(lastResp) : "";
        string takeover = "";
        if (rc > baselineRespCount && lastResp != null) {
          var subAll = lastResp.FindAll(TreeScope.Descendants, Condition.TrueCondition);
          takeover = DetectTakeover(subAll);
        } else if (stopBtn == null) {
          takeover = DetectTakeover(all);
        }
        string threadTitle = ReadActiveThreadTitle(all);
        string phase = "running";
        if (!string.IsNullOrEmpty(takeover)) phase = "awaiting_takeover";
        else if (stopBtn == null && rc > baselineRespCount && text.Length > 0) phase = "completed";

        return "{"
          + "\\"ok\\":true,"
          + "\\"phase\\":\\"" + phase + "\\","
          + "\\"isGenerating\\":" + (stopBtn != null ? "true" : "false") + ","
          + "\\"userCount\\":" + uc + ","
          + "\\"respCount\\":" + rc + ","
          + "\\"takeoverReason\\":\\"" + Esc(takeover) + "\\","
          + "\\"threadTitle\\":\\"" + Esc(threadTitle) + "\\","
          + "\\"text\\":\\"" + Esc(text) + "\\""
          + "}";
      });
    } catch (Exception ex) {
      return "{\\"ok\\":false,\\"phase\\":\\"failed\\",\\"error\\":\\"" + Esc(ex.Message) + "\\"}";
    } finally {
      if (hDesk != IntPtr.Zero) CloseDesktop(hDesk);
    }
  }

  public static string CancelTurn(int[] pids, string bgName) {
    bool isBg; IntPtr hDesk; string winTitle;
    IntPtr hwnd = LocateWindow(pids, bgName, out isBg, out hDesk, out winTitle);
    if (hwnd == IntPtr.Zero) return "{\\"ok\\":false,\\"error\\":\\"window not found\\"}";
    try {
      return RunOnDesk(hDesk, isBg, delegate() {
        var root = AutomationElement.FromHandle(hwnd);
        var all = GetAll(root);
        var stopBtn = FindButton(all, "(Stop response|Stop generating|停止生成|停止回复|停止回答)");
        if (stopBtn != null) {
          return "{\\"ok\\":" + (TryInvoke(stopBtn) ? "true" : "false") + "}";
        }
        return "{\\"ok\\":true,\\"alreadyStopped\\":true}";
      });
    } finally {
      if (hDesk != IntPtr.Zero) CloseDesktop(hDesk);
    }
  }

  public static int LaunchWebApp(string exePath, string url, string userDataDir, string deskName) {
    string args = "\\"" + exePath + "\\" --app=" + url;
    if (!string.IsNullOrEmpty(userDataDir)) args += " --user-data-dir=\\"" + userDataDir + "\\"";
    STARTUPINFO si = new STARTUPINFO();
    si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
    if (!string.IsNullOrEmpty(deskName)) si.lpDesktop = "WinSta0\\\\" + deskName;
    PROCESS_INFORMATION pi;
    bool ok = CreateProcess(exePath, args, IntPtr.Zero, IntPtr.Zero, false, 0, IntPtr.Zero, null, ref si, out pi);
    if (!ok) return -1;
    int pid = pi.dwProcessId;
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    return pid;
  }
}
`;
