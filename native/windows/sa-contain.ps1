# Shadow Army's Windows guardian (spec v2 PO-19). Run from the installed package, never from a copy:
#   powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File <this file> guard
# With no argument it does one other operation (dacl, folders, process or watch), named by the "op" of
# its one JSON request line, answers in JSON lines, and exits 0, a failure being one {"error"} line.
# It loads SaContain.dll from beside itself with Add-Type -Path, which compiles nothing (VER-6).
# Exit codes: 0 ended and confirmed, 1 failed, 2 refused (an unknown operation),
# 3 ConstrainedLanguage mode, 4 the DLL failed to load. A refusal is one JSON line on standard output,
# where nothing else is yet: no CLI has started. That mode allows no method call that writes to standard error.
#
# Stopping a stuck post office or guardian by hand: the dacl operation (PO-3) leaves the user only
# PROCESS_TERMINATE, SYNCHRONIZE and PROCESS_QUERY_LIMITED_INFORMATION on it, so taskkill /F, Stop-Process -Force
# and Node's process.kill(pid) are refused. A handle asking for PROCESS_TERMINATE alone ends it, from Windows PowerShell:
#   [Diagnostics.Process]::GetProcessById(<pid>).Kill()
# Ending a guardian closes its job, which ends its CLI and everything the CLI started.
$ErrorActionPreference = 'Stop'

# Smart App Control's state (PO-19): 0 off, 1 on, 2 evaluation; -1 when it can't be read.
function Read-SmartAppControl {
  $policy = Get-ItemProperty -Path 'HKLM:\SYSTEM\CurrentControlSet\Control\CI\Policy' -Name 'VerifiedAndReputablePolicyState' -ErrorAction SilentlyContinue
  if ($null -eq $policy) { return -1 }
  try { return [int]$policy.VerifiedAndReputablePolicyState } catch { return -1 }
}

# Built by string operations alone, which ConstrainedLanguage mode allows.
function Write-Refusal([string]$reason, [string]$detail) {
  $text = ($detail -replace '\\', '\\' -replace '"', '\"' -replace "[`r`n`t]", ' ')
  $line = '{"kind":"refused","reason":"' + $reason + '","detail":"' + $text + '","smartAppControl":' + (Read-SmartAppControl) + '}'
  Write-Output $line
}

# The language-mode check comes before anything else (PO-19).
$mode = [string]$ExecutionContext.SessionState.LanguageMode
if ($mode -ne 'FullLanguage') {
  Write-Refusal 'language mode' $mode
  exit 3
}

try {
  Add-Type -Path (Join-Path $PSScriptRoot 'SaContain.dll')
} catch {
  $error0 = $_.Exception
  while ($null -ne $error0.InnerException) { $error0 = $error0.InnerException }
  Write-Refusal 'dll load' ('0x{0:X8} {1}' -f $error0.HResult, $error0.Message)
  exit 4
}

exit ([ShadowArmy.SaContain]::Main([string[]]$args))
