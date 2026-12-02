import { hostToolchain, prepareHostPtyCommand } from "@bb/process-utils";
import { join } from "node:path";

const supervisor = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
  Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;

public static class AcpProcessJob {
    const uint KillOnJobClose = 0x2000;
    const int JobObjectExtendedLimitInformation = 9;

    [StructLayout(LayoutKind.Sequential)]
    struct BasicLimits {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint MaxProcesses;
        public UIntPtr Affinity;
        public uint Priority, Scheduling;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct ExtendedLimits {
        public BasicLimits Basic;
        public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }
    [DllImport("kernel32", SetLastError = true)]
    static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref ExtendedLimits limits, int length);
    [DllImport("kernel32", SetLastError = true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32", SetLastError = true)]
    static extern uint WaitForMultipleObjects(uint count, IntPtr[] handles, bool waitAll, uint milliseconds);
    [DllImport("kernel32")]
    static extern IntPtr GetStdHandle(int id);
    [DllImport("kernel32")]
    static extern bool SetStdHandle(int id, IntPtr handle);
    [DllImport("kernel32")]
    static extern bool CloseHandle(IntPtr handle);

    public static int Run(int ownerId, string executable, string arguments) {
        using (var owner = Process.GetProcessById(ownerId))
        using (var self = Process.GetCurrentProcess()) {
            IntPtr ownerHandle = owner.Handle;
            if (owner.HasExited || owner.StartTime.ToUniversalTime() > self.StartTime.ToUniversalTime()) return 1;
            var limits = new ExtendedLimits();
            limits.Basic.Flags = KillOnJobClose;
            IntPtr job = CreateJobObject(IntPtr.Zero, null);
            if (job == IntPtr.Zero || !SetInformationJobObject(job, JobObjectExtendedLimitInformation, ref limits, Marshal.SizeOf(limits)) ||
                !AssignProcessToJobObject(job, self.Handle)) throw new Win32Exception();
            var start = new ProcessStartInfo(executable, arguments) { UseShellExecute = false };
            using (var agent = Process.Start(start)) {
                for (int id = -10; id >= -12; id--) {
                    IntPtr pipe = GetStdHandle(id);
                    SetStdHandle(id, IntPtr.Zero);
                    CloseHandle(pipe);
                }
                uint result = WaitForMultipleObjects(2, new IntPtr[] { ownerHandle, agent.Handle }, false, uint.MaxValue);
                if (result == 1) return agent.ExitCode;
                if (result == 0) return 1;
                throw new Win32Exception();
            }
        }
    }
}
'@
  $launch = [Environment]::GetEnvironmentVariable('BB_ACP_WINDOWS_LAUNCH') | ConvertFrom-Json
  [Environment]::SetEnvironmentVariable('BB_ACP_WINDOWS_LAUNCH', $null)
  $code = [AcpProcessJob]::Run($launch.owner, $launch.command, $launch.arguments)
  [Environment]::Exit($code)
} catch {
  $cause = $_.Exception.GetBaseException()
  if ($cause -is [ComponentModel.Win32Exception] -and $cause.NativeErrorCode -in 2,3) {
    [Console]::Error.WriteLine("ENOENT: " + $cause.Message)
  } else {
    [Console]::Error.WriteLine($cause.Message)
  }
  [Environment]::Exit(1)
}
`;

function windowsArgument(value: string): string {
  const escaped = value
    .replace(/(\\*)"/gu, '$1$1\\"')
    .replace(/(\\+)$/u, "$1$1");
  return `"${escaped}"`;
}

export function windowsAgentJob(request: {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}) {
  const launch =
    request.command === process.execPath ||
    hostToolchain.resolve(request.command, request) !== null
      ? prepareHostPtyCommand(request.command, request.args, request)
      : request;
  const argumentsLine =
    typeof launch.args === "string"
      ? launch.args
      : launch.args.map(windowsArgument).join(" ");
  return {
    command: join(
      process.env.SystemRoot ?? "C:\\Windows",
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    ),
    args: [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-OutputFormat",
      "Text",
      "-EncodedCommand",
      Buffer.from(supervisor, "utf16le").toString("base64"),
    ],
    cwd: request.cwd,
    env: {
      ...launch.env,
      BB_ACP_WINDOWS_LAUNCH: JSON.stringify({
        owner: process.pid,
        command: launch.command,
        arguments: argumentsLine,
      }),
    },
  };
}
