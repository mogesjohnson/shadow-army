// Shadow Army's Windows guardian (spec v2 PO-9, PO-10, PO-19), loaded by sa-contain.ps1 with
// `Add-Type -Path`: the script compiles nothing. Built for .NET Framework 4 (Windows PowerShell 5.1)
// by scripts/build-native-windows.mjs. Written as C# 5 so either compiler builds it.
// Run with no argument, it does one of PO-19's other operations, named by its request line.
using System;
using System.Collections;
using System.Collections.Generic;
using System.ComponentModel;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;

namespace ShadowArmy {
public static class SaContain {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct STARTUPINFO { public int cb; public string reserved, desktop, title; public int x,y,xSize,ySize,xChars,yChars,fill,flags; public short show,reserved2; public IntPtr reservedPtr,input,output,error; }
  [StructLayout(LayoutKind.Sequential)] struct STARTUPINFOEX { public STARTUPINFO startup; public IntPtr attributes; }
  [StructLayout(LayoutKind.Sequential)] struct PROCESS_INFORMATION { public IntPtr process,thread; public uint pid,tid; }
  [StructLayout(LayoutKind.Sequential)] struct BASIC_LIMIT { public long processTime,jobTime; public uint flags; public UIntPtr min,max; public uint activeLimit; public UIntPtr affinity; public uint priority,scheduling; }
  [StructLayout(LayoutKind.Sequential)] struct IO_COUNTERS { public ulong readOps,writeOps,otherOps,readBytes,writeBytes,otherBytes; }
  [StructLayout(LayoutKind.Sequential)] struct EXTENDED_LIMIT { public BASIC_LIMIT basic; public IO_COUNTERS io; public UIntPtr processMemory,jobMemory,peakProcess,peakJob; }
  [StructLayout(LayoutKind.Sequential)] struct ACCOUNTING { public long user,kernel,periodUser,periodKernel; public uint faults,total,active,terminated; }
  [DllImport("kernel32.dll",SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr security,string name);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job,int kind,ref EXTENDED_LIMIT info,uint length);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job,int kind,out ACCOUNTING info,uint length,IntPtr result);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job,int kind,IntPtr info,uint length,IntPtr result);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool TerminateJobObject(IntPtr job,uint code);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll",SetLastError=true)] static extern IntPtr GetStdHandle(int which);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool SetHandleInformation(IntPtr handle,uint mask,uint flags);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool InitializeProcThreadAttributeList(IntPtr list,int count,uint flags,ref IntPtr size);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool UpdateProcThreadAttribute(IntPtr list,uint flags,IntPtr attribute,IntPtr value,IntPtr size,IntPtr previous,IntPtr returned);
  [DllImport("kernel32.dll")] static extern void DeleteProcThreadAttributeList(IntPtr list);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool CreateProcess(string file,StringBuilder command,IntPtr processSecurity,IntPtr threadSecurity,bool inherit,uint flags,IntPtr env,string cwd,ref STARTUPINFOEX startup,out PROCESS_INFORMATION process);
  [DllImport("kernel32.dll",SetLastError=true)] static extern uint ResumeThread(IntPtr thread);
  [DllImport("kernel32.dll",SetLastError=true)] static extern uint WaitForSingleObject(IntPtr handle,uint timeout);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr process,out uint code);
  [DllImport("kernel32.dll",SetLastError=true)] static extern IntPtr OpenProcess(uint access,bool inherit,uint pid);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetProcessTimes(IntPtr process,out long creation,out long exit,out long kernel,out long user);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool IsProcessInJob(IntPtr process,IntPtr job,out bool result);
  [DllImport("kernel32.dll")] static extern uint GetCurrentProcessId();
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [StructLayout(LayoutKind.Sequential)] struct BASIC_INFO { public IntPtr exitStatus,peb,affinity,priority,id,parent; }
  [StructLayout(LayoutKind.Sequential)] struct THREADENTRY32 { public uint size,usage,thread,owner; public int basePriority,deltaPriority; public uint flags; }
  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr process,int kind,ref BASIC_INFO info,int length,IntPtr returned);
  [DllImport("kernel32.dll",SetLastError=true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags,uint pid);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool Thread32First(IntPtr snapshot,ref THREADENTRY32 entry);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool Thread32Next(IntPtr snapshot,ref THREADENTRY32 entry);
  [DllImport("kernel32.dll",SetLastError=true)] static extern IntPtr OpenThread(uint access,bool inherit,uint tid);
  [DllImport("kernel32.dll",SetLastError=true)] static extern uint GetProcessIdOfThread(IntPtr thread);
  [DllImport("advapi32.dll")] static extern uint SetSecurityInfo(IntPtr handle,int type,uint info,IntPtr owner,IntPtr group,byte[] dacl,IntPtr sacl);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern IntPtr CreateFile(string path,uint access,uint share,IntPtr security,uint disposition,uint flags,IntPtr template);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool CreateDirectory(string path,ref SECURITY_ATTRIBUTES security);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetFileInformationByHandle(IntPtr file,out FILE_INFO info);
  [DllImport("advapi32.dll")] static extern uint GetSecurityInfo(IntPtr handle,int type,uint info,out IntPtr owner,out IntPtr group,out IntPtr dacl,out IntPtr sacl,out IntPtr descriptor);
  [DllImport("advapi32.dll")] static extern uint GetSecurityDescriptorLength(IntPtr descriptor);
  [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr memory);
  [DllImport("advapi32.dll",SetLastError=true)] static extern bool SetKernelObjectSecurity(IntPtr handle,uint info,byte[] descriptor);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern uint GetFinalPathNameByHandle(IntPtr file,StringBuilder path,uint length,uint flags);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern uint GetLongPathName(string path,StringBuilder full,uint length);
  [StructLayout(LayoutKind.Sequential)] struct SECURITY_ATTRIBUTES { public int length; public IntPtr descriptor; public bool inherit; }
  [StructLayout(LayoutKind.Sequential)] struct FILE_INFO { public uint attributes,c1,c2,a1,a2,w1,w2,volume,sizeHigh,sizeLow,links,indexHigh,indexLow; }
  static void Check(bool value) { if(!value) throw new Win32Exception(Marshal.GetLastWin32Error()); }

  // Exit codes as sa-contain.ps1 lists them: 0 ended and confirmed, 1 failed, 2 refused (on standard output).
  public static int Main(string[] args) {
    if(args.Length==1 && args[0]=="guard") return Guard(Console.OpenStandardInput());
    if(args.Length==0) return Operation(Console.OpenStandardInput());
    Console.Out.WriteLine("{\"kind\":\"refused\",\"reason\":\"unknown operation\"}"); return 2;
  }

  // PO-19's one-shot operations (src/v2/contain/windowsOps.ts): one JSON request line with its "op", then one JSON line
  // per result on standard output, in UTF-8. A failure is one {"error"} line and exit 0, so the post office gets its reason.
  static StreamWriter Out;
  static void Emit(object value) { Out.Write(Json.Serialize(value)+"\n"); }
  static int Operation(Stream input) {
    Out=new StreamWriter(Console.OpenStandardOutput(),new UTF8Encoding(false)); Out.AutoFlush=true;
    try {
      var request=Bootstrap(input);
      switch(Text(request,"op")) {
        case "process":
          // PO-1: null when no live process has the pid; a creation time that can't be read is an error, not "ended".
          foreach(uint pid in Pids(request)) {
            long start=StartTimeOf(pid,IntPtr.Zero); if(start<0) throw new Exception("the creation time of pid "+pid+" can't be read");
            Emit(new Dictionary<string,object> { {"pid",pid}, {"created",start>0 ? (object)Stamp(start) : null} });
          }
          return 0;
        case "watch": return Watch(Pid(request.ContainsKey("pid") ? request["pid"] : null),input);
        case "dacl": Emit(ShieldParent()); return 0;
        case "folders": Folders(request); return 0;
      }
    } catch(Exception error) { Emit(new Dictionary<string,object> { {"error",error.Message} }); return 0; }
    Out.Write("{\"kind\":\"refused\",\"reason\":\"unknown operation\"}\n"); return 2;
  }
  static uint Pid(object value) {
    long pid=value is int ? (int)value : value is long ? (long)value : 0;
    if(pid<1 || pid>uint.MaxValue) throw new Exception("not a process id: "+value); return (uint)pid;
  }
  static List<uint> Pids(Dictionary<string,object> request) {
    object value; var list=request.TryGetValue("pids",out value) ? value as IList : null; if(list==null) throw new Exception("the request has no pids");
    var pids=new List<uint>(); foreach(object item in list) pids.Add(Pid(item)); return pids;
  }

  // PO-3: the owner's user and SYSTEM get PROCESS_QUERY_LIMITED_INFORMATION, SYNCHRONIZE and PROCESS_TERMINATE on the process,
  // THREAD_QUERY_LIMITED_INFORMATION and SYNCHRONIZE on each thread, and nothing else. The OWNER RIGHTS (OW) entry takes away
  // the owner's implicit READ_CONTROL and WRITE_DAC, so no process of the user's can put the old DACL back.
  static byte[] Dacl(string sddl) {
    var acl=new System.Security.AccessControl.RawSecurityDescriptor(sddl).DiscretionaryAcl;
    var bytes=new byte[acl.BinaryLength]; acl.GetBinaryForm(bytes,0); return bytes;
  }
  static string User() { return System.Security.Principal.WindowsIdentity.GetCurrent().User.Value; }
  static string Rights(string mask,string user) { return "D:P(A;;"+mask+";;;"+user+")(A;;"+mask+";;;SY)(A;;"+mask+";;;OW)"; }
  // SE_KERNEL_OBJECT, DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION: no inherited entry is added back.
  static uint SetDacl(IntPtr handle,byte[] dacl) { return SetSecurityInfo(handle,6,0x80000004,IntPtr.Zero,IntPtr.Zero,dacl,IntPtr.Zero); }

  // "process": the process DACL was set; "threads": threads given theirs; "open": threads that kept the default one.
  // A thread started later gets Windows' default thread DACL (PO-3), and the token's default DACL is left as it is.
  static Dictionary<string,object> Shield(uint pid,IntPtr process) {
    string user=User(); uint error=SetDacl(process,Dacl(Rights("0x101001",user)));
    var result=new Dictionary<string,object> { {"process",error==0} };
    if(error!=0) result["reason"]=new Win32Exception((int)error).Message;
    byte[] threadDacl=Dacl(Rights("0x100800",user)); int[] counts=new int[2]; // threads set, threads left open
    // A snapshot or a listing that fails keeps the process result, and says the thread count is partial.
    IntPtr snapshot=CreateToolhelp32Snapshot(4,0);
    if(snapshot==new IntPtr(-1)) result["threadError"]="the threads can't be listed: "+new Win32Exception(Marshal.GetLastWin32Error()).Message;
    else try {
      var entry=new THREADENTRY32(); entry.size=(uint)Marshal.SizeOf(typeof(THREADENTRY32));
      for(bool more=Thread32First(snapshot,ref entry);more;more=Thread32Next(snapshot,ref entry)) ShieldThread(entry,pid,threadDacl,counts);
      int last=Marshal.GetLastWin32Error(); // ERROR_NO_MORE_FILES is the listing's normal end
      if(last!=18) result["threadError"]="the thread listing stopped early: "+new Win32Exception(last).Message;
    } finally { CloseHandle(snapshot); }
    result["threads"]=counts[0]; result["open"]=counts[1]; return result;
  }
  static void ShieldThread(THREADENTRY32 entry,uint pid,byte[] dacl,int[] counts) {
    if(entry.owner!=pid) return;
    IntPtr thread=OpenThread(0x40800,false,entry.thread); // WRITE_DAC | THREAD_QUERY_LIMITED_INFORMATION
    if(thread==IntPtr.Zero) { counts[1]++; return; }
    // A thread id the snapshot listed can have been reused by another process's thread since.
    try { if(GetProcessIdOfThread(thread)!=pid) return; if(SetDacl(thread,dacl)==0) counts[0]++; else counts[1]++; } finally { CloseHandle(thread); }
  }

  // The dacl operation's target is the post office: the process that started this one, and started before it.
  static Dictionary<string,object> ShieldParent() {
    var info=new BASIC_INFO(); int status=NtQueryInformationProcess(GetCurrentProcess(),0,ref info,Marshal.SizeOf(typeof(BASIC_INFO)),IntPtr.Zero);
    if(status!=0) throw new Exception("the parent process can't be read: NTSTATUS 0x"+status.ToString("X8"));
    uint parent=(uint)info.parent.ToInt64(); string refusal=null;
    IntPtr handle=OpenProcess(0x41000,false,parent); // WRITE_DAC | PROCESS_QUERY_LIMITED_INFORMATION
    if(handle==IntPtr.Zero) refusal="the post office can't be opened: "+new Win32Exception(Marshal.GetLastWin32Error()).Message;
    else {
      long created,self,exit,kernel,user;
      if(!GetProcessTimes(handle,out created,out exit,out kernel,out user) || !GetProcessTimes(GetCurrentProcess(),out self,out exit,out kernel,out user) || created>=self) refusal="the process that started the script has ended";
    }
    try { return refusal==null ? Shield(parent,handle) : new Dictionary<string,object> { {"process",false}, {"threads",0}, {"open",0}, {"reason",refusal} }; }
    finally { if(handle!=IntPtr.Zero) CloseHandle(handle); }
  }

  // PO-19's folders: one line per folder, in the order asked. A folder is opened without following a reparse point. PO-5:
  // every folder is checked before anything is written. If one that exists is another user's, a reparse point, under one,
  // or can't be read, nothing is created or narrowed, and the lines are what that look found. Otherwise each is created, or
  // narrowed to the user, SYSTEM and Administrators, while every folder before it passed: it existed (or was made), the user
  // owns it, and it is no reparse point. A missing folder that wasn't made adds "exists":false; one that can't be read, "error".
  // A missing folder is checked by the nearest folder above it that exists: under a reparse point, it is one too.
  static string FolderRights(string user) { return "D:P(A;OICI;FA;;;"+user+")(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)"; }
  static void Folders(Dictionary<string,object> request) {
    object value; var list=request.TryGetValue("folders",out value) ? value as IList : null; if(list==null) throw new Exception("the request has no folders");
    var paths=new List<string>(); var wanted=new List<bool>();
    foreach(object item in list) {
      var folder=item as Dictionary<string,object>; object path,create;
      if(folder==null || !folder.TryGetValue("path",out path) || !Absolute(path as string)) throw new Exception("not a folder request: "+Json.Serialize(item));
      paths.Add((string)path); wanted.Add(folder.TryGetValue("create",out create) && create is bool && (bool)create);
    }
    string user=User(); var looked=new List<Dictionary<string,object>>(); bool clear=true;
    foreach(string path in paths) { var result=Guarded(path,user,false,false); looked.Add(result); clear=clear && !result.ContainsKey("error") && !(bool)result["reparsePoint"] && (result.ContainsKey("exists") || Passed(result)); }
    if(!clear) { foreach(var result in looked) Emit(result); return; }
    bool passing=true;
    for(int i=0;i<paths.Count;i++) {
      var result=Guarded(paths[i],user,passing && wanted[i],passing);
      passing=passing && !result.ContainsKey("error") && Passed(result); Emit(result);
    }
  }
  static bool Passed(Dictionary<string,object> result) { return (bool)result["ownedByUser"] && !(bool)result["reparsePoint"]; }
  // A folder that can't be read is its own line, so the folders before it keep theirs.
  static Dictionary<string,object> Guarded(string path,string user,bool create,bool narrow) {
    try { return Folder(path,user,create,narrow); }
    catch(Exception error) { return new Dictionary<string,object> { {"path",path}, {"ownedByUser",false}, {"reparsePoint",false}, {"created",false}, {"narrowed",false}, {"error",error.Message} }; }
  }
  // A drive's root ("C:\...") or a UNC path ("\\server\share\..."); never "C:foo" or "\foo", which depend on the current
  // directory, nor a device namespace ("\\?\", "\\.\"), which skips Windows' path rules.
  static bool Absolute(string path) {
    if(path==null || path.Length<3 || path.IndexOf('\0')>=0) return false;
    if(Slash(path[0]) && Slash(path[1])) return path[2]!='?' && path[2]!='.' && !Slash(path[2]);
    return char.IsLetter(path[0]) && path[1]==':' && Slash(path[2]);
  }
  static bool Slash(char c) { return c=='\\' || c=='/'; }
  static Dictionary<string,object> Folder(string path,string user,bool create,bool narrow) {
    var result=new Dictionary<string,object> { {"path",path}, {"ownedByUser",false}, {"reparsePoint",false}, {"created",false}, {"narrowed",false} };
    bool writable; IntPtr handle=OpenFolder(path,out writable);
    if(handle==IntPtr.Zero) {
      // A missing folder's nearest folder that exists is checked before anything is made, in the dry pass and again here.
      string above=Above(path);
      if(above!=null) { result["reparsePoint"]=true; result["reason"]=above; result["exists"]=false; return result; }
    }
    if(handle==IntPtr.Zero && create) {
      // CreateDirectory makes one level: a missing folder whose parent is also missing fails with "cannot find the path" (error 3), and the
      // batch is then closed: later folders are still read, but none is made or narrowed (review 189 C3, 210 C1). The caller lists a folder's parents before it, so each parent is made or checked first.
      var made=new System.Security.AccessControl.RawSecurityDescriptor("O:"+user+FolderRights(user));
      var bytes=new byte[made.BinaryLength]; made.GetBinaryForm(bytes,0); var pin=GCHandle.Alloc(bytes,GCHandleType.Pinned);
      try {
        var security=new SECURITY_ATTRIBUTES(); security.length=Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)); security.descriptor=pin.AddrOfPinnedObject();
        if(CreateDirectory(path,ref security)) result["created"]=true; else { int error=Marshal.GetLastWin32Error(); if(error!=183) throw new Win32Exception(error); }
      } finally { pin.Free(); }
      // Made here, or by someone else since the first look: either way it is checked like any other folder.
      handle=OpenFolder(path,out writable);
    }
    if(handle==IntPtr.Zero) { result["exists"]=false; return result; }
    try {
      FILE_INFO info; Check(GetFileInformationByHandle(handle,out info));
      bool reparse=(info.attributes&0x400)!=0; result["reparsePoint"]=reparse;
      if(!reparse && (info.attributes&0x10)==0) throw new Exception(path+" is not a folder");
      // The leaf isn't followed, but a folder above it can be a link: then the folder opened is somewhere else.
      string actual=reparse ? null : Redirected(handle,path);
      if(actual!=null) { reparse=true; result["reparsePoint"]=true; result["reason"]="a folder above it is a reparse point: it is "+actual; }
      var descriptor=Descriptor(handle); bool owned=descriptor.Owner!=null && descriptor.Owner.Value==user; result["ownedByUser"]=owned;
      if(!narrow || reparse || !owned || !Wide(descriptor,user)) return result;
      if(!writable) throw new Exception(path+" can't be narrowed: its DACL can't be written");
      // By the handle opened above, so a folder swapped since can't take the change. SetKernelObjectSecurity sets this
      // folder's DACL alone: unlike SetSecurityInfo it doesn't propagate it to what is already inside, which keeps its own
      // entries (a folder inside that PO-5 names is narrowed on its own line). DACL_SECURITY_INFORMATION | PROTECTED_DACL.
      var narrowed=new System.Security.AccessControl.RawSecurityDescriptor(FolderRights(user));
      var bytes=new byte[narrowed.BinaryLength]; narrowed.GetBinaryForm(bytes,0);
      Check(SetKernelObjectSecurity(handle,0x80000004,bytes));
      result["narrowed"]=true; return result;
    } finally { CloseHandle(handle); }
  }
  // For a missing folder: why the nearest folder above it that exists is a reparse point or reached through one, else null.
  static string Above(string path) {
    for(string up=Path.GetDirectoryName(path);up!=null;up=Path.GetDirectoryName(up)) {
      bool writable; IntPtr handle=OpenFolder(up,out writable); if(handle==IntPtr.Zero) continue;
      try {
        FILE_INFO info; Check(GetFileInformationByHandle(handle,out info));
        if((info.attributes&0x400)!=0) return "a folder above it is a reparse point: "+up;
        string actual=Redirected(handle,up); return actual==null ? null : "a folder above it is a reparse point: it is "+actual;
      } finally { CloseHandle(handle); }
    }
    return null;
  }
  // OPEN_EXISTING with BACKUP_SEMANTICS | OPEN_REPARSE_POINT: FILE_READ_ATTRIBUTES | READ_CONTROL, with WRITE_DAC unless on a folder
  // whose DACL the user can't change. Zero when there is no such folder.
  static IntPtr OpenFolder(string path,out bool writable) {
    foreach(uint access in new uint[] { 0x60080, 0x20080 }) {
      IntPtr handle=CreateFile(path,access,7,IntPtr.Zero,3,0x02200000,IntPtr.Zero);
      if(handle!=new IntPtr(-1)) { writable=access==0x60080; return handle; }
      int error=Marshal.GetLastWin32Error(); if(error==2 || error==3) { writable=false; return IntPtr.Zero; } if(error!=5) throw new Win32Exception(error);
    }
    throw new Exception(path+" can't be opened: "+new Win32Exception(5).Message);
  }
  // The folder's own path when an ancestor is a link (a junction, a symbolic link, a mount point), else null. FILE_NAME_NORMALIZED
  // | VOLUME_NAME_DOS, compared with the request's long form, so an 8.3 name in it ("RUNNER~1") isn't taken for a link.
  static string Redirected(IntPtr handle,string path) {
    var actual=new StringBuilder(32768); uint length=GetFinalPathNameByHandle(handle,actual,32768,0); Check(length>0 && length<32768);
    var asked=new StringBuilder(32768); length=GetLongPathName(Path.GetFullPath(path),asked,32768); Check(length>0 && length<32768);
    string found=Canonical(actual.ToString()); return string.Equals(found,Canonical(asked.ToString()),StringComparison.OrdinalIgnoreCase) ? null : found;
  }
  static string Canonical(string path) {
    path=path.Replace('/','\\');
    if(path.StartsWith("\\\\?\\UNC\\")) path="\\\\"+path.Substring(8); else if(path.StartsWith("\\\\?\\")) path=path.Substring(4);
    return path.TrimEnd('\\');
  }
  // OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION.
  static System.Security.AccessControl.RawSecurityDescriptor Descriptor(IntPtr handle) {
    IntPtr owner,group,dacl,sacl,descriptor; uint error=GetSecurityInfo(handle,1,5,out owner,out group,out dacl,out sacl,out descriptor);
    if(error!=0) throw new Win32Exception((int)error);
    try { var bytes=new byte[GetSecurityDescriptorLength(descriptor)]; Marshal.Copy(descriptor,bytes,0,bytes.Length); return new System.Security.AccessControl.RawSecurityDescriptor(bytes,0); }
    finally { LocalFree(descriptor); }
  }
  // Wide: inheriting, or any entry but an allow for the user, SYSTEM or Administrators (a NULL DACL grants everyone everything).
  static bool Wide(System.Security.AccessControl.RawSecurityDescriptor descriptor,string user) {
    var acl=descriptor.DiscretionaryAcl;
    if(acl==null || (descriptor.ControlFlags&System.Security.AccessControl.ControlFlags.DiscretionaryAclProtected)==0) return true;
    foreach(System.Security.AccessControl.GenericAce ace in acl) {
      var common=ace as System.Security.AccessControl.CommonAce; if(common==null || common.AceQualifier!=System.Security.AccessControl.AceQualifier.AccessAllowed) return true;
      string sid=common.SecurityIdentifier.Value; if(sid!=user && sid!="S-1-5-18" && sid!="S-1-5-32-544") return true;
    }
    return false;
  }

  // PO-19's watch: the process that started the post office, opened with SYNCHRONIZE and PROCESS_QUERY_LIMITED_INFORMATION.
  // "gone" only when no process has the pid; it reports "ended" when that process ends, and stops when its standard input closes.
  static int Watch(uint pid,Stream input) {
    IntPtr handle=OpenProcess(0x101000,false,pid);
    // PO-19: a starter the script can't open has ended. "gone" alone when no process has the pid; with a reason when one
    // does but refused the handle, so the log can tell the two apart. Neither is a watcher failure.
    if(handle==IntPtr.Zero) {
      int error=Marshal.GetLastWin32Error(); var gone=new Dictionary<string,object> { {"event","gone"} };
      if(error!=87) gone["reason"]="the starter can't be opened: "+new Win32Exception(error).Message;
      Emit(gone); return 0;
    }
    try {
      long creation,exit,kernel,user; Check(GetProcessTimes(handle,out creation,out exit,out kernel,out user));
      Emit(new Dictionary<string,object> { {"event","started"}, {"created",Stamp(creation)} });
      var ended=new ManualResetEvent(false); ended.SafeWaitHandle=new Microsoft.Win32.SafeHandles.SafeWaitHandle(handle,false);
      var closed=new ManualResetEvent(false);
      var reader=new Thread(delegate() { try { while(input.ReadByte()!=-1) {} } catch {} closed.Set(); });
      reader.IsBackground=true; reader.Start();
      if(WaitHandle.WaitAny(new WaitHandle[] { ended, closed })==0) Emit(new Dictionary<string,object> { {"event","ended"} });
      return 0;
    } finally { CloseHandle(handle); }
  }

  static readonly object JobGate=new object(),WriteGate=new object();
  static readonly JavaScriptSerializer Json=new JavaScriptSerializer();
  static StreamWriter Reports;
  static IntPtr Job; // read and closed under JobGate, so a listing never queries a closed or reused handle
  // A report the connection can't take is dropped: a lost connection is the control thread's to act on (PO-10).
  static void Report(object value) { string line=Json.Serialize(value); lock(WriteGate) { try { Reports.Write(line+"\n"); } catch(IOException) {} catch(ObjectDisposedException) {} } }

  // PO-11's identity: the creation time (FILETIME) from a PROCESS_QUERY_LIMITED_INFORMATION handle, as a
  // string, since a JSON number past 2^53 loses ticks. 0 when the process is known not to be a live
  // member (gone, ended, or given a job, not in it: its pid was reused); -1 when a query failed.
  static long StartTimeOf(uint pid,IntPtr job) {
    IntPtr handle=OpenProcess(0x1000,false,pid); if(handle==IntPtr.Zero) return Marshal.GetLastWin32Error()==87 ? 0 : -1;
    try {
      bool inside; if(job!=IntPtr.Zero) { if(!IsProcessInJob(handle,job,out inside)) return -1; if(!inside) return 0; }
      uint code; if(!GetExitCodeProcess(handle,out code)) return -1; if(code!=259) return 0;
      long creation,exit,kernel,user; if(!GetProcessTimes(handle,out creation,out exit,out kernel,out user)) return -1; if(exit!=0) return 0;
      return creation>0 ? creation : -1;
    } finally { CloseHandle(handle); }
  }
  static string Stamp(long value) { return value.ToString(CultureInfo.InvariantCulture); }

  // Every live process in the job (JobObjectBasicProcessIdList); a pid whose identity can't be read goes to unverified.
  static List<object> Members(IntPtr job,List<uint> unverified) {
    if(job==IntPtr.Zero) throw new Exception("the session job is closed");
    for(int capacity=64;;capacity*=4) {
      int bytes=8+capacity*IntPtr.Size; IntPtr buffer=Marshal.AllocHGlobal(bytes);
      try {
        if(!QueryInformationJobObject(job,3,buffer,(uint)bytes,IntPtr.Zero)) { int error=Marshal.GetLastWin32Error(); if(error==234 && capacity<65536) continue; throw new Win32Exception(error); }
        int assigned=Marshal.ReadInt32(buffer,0),listed=Marshal.ReadInt32(buffer,4);
        if(assigned>listed) { if(capacity<65536) continue; throw new Exception("the job holds more processes than one listing can read"); }
        var found=new List<object>();
        for(int i=0;i<listed;i++) { uint pid=(uint)Marshal.ReadIntPtr(buffer,8+i*IntPtr.Size).ToInt64(); long start=StartTimeOf(pid,job); if(start>0) found.Add(new Dictionary<string,object> { {"pid",pid}, {"creationTime",Stamp(start)} }); else if(start<0) unverified.Add(pid); }
        return found;
      } finally { Marshal.FreeHGlobal(buffer); }
    }
  }

  // PO-19: one line of JSON, read a byte at a time so nothing after it is taken from the CLI's standard input.
  static Dictionary<string,object> Bootstrap(Stream input) {
    var header=new MemoryStream(); int next;
    while((next=input.ReadByte())!=-1 && next!=10) { if(header.Length>=1048576) throw new Exception("the start line is over 1 MiB"); header.WriteByte((byte)next); }
    if(next!=10) throw new Exception("standard input closed before the start line");
    return Json.Deserialize<Dictionary<string,object>>(Encoding.UTF8.GetString(header.ToArray()));
  }
  static string Text(Dictionary<string,object> config,string key) { object value; if(!config.TryGetValue(key,out value) || !(value is string)) throw new Exception("the start line has no "+key); return (string)value; }

  // A sorted, NUL-separated UTF-16 block for CREATE_UNICODE_ENVIRONMENT; null keeps the guardian's own.
  static IntPtr EnvironmentBlock(Dictionary<string,object> config) {
    object value; if(!config.TryGetValue("env",out value) || value==null) return IntPtr.Zero;
    var entries=value as Dictionary<string,object>; if(entries==null) throw new Exception("env is not an object");
    var names=new List<string>(entries.Keys); names.Sort(StringComparer.OrdinalIgnoreCase);
    var block=new StringBuilder();
    foreach(string name in names) { string text=entries[name] as string; if(text==null || name.Length==0 || name.IndexOf('=')>0 || (name+text).IndexOf('\0')>=0) throw new Exception("env entry "+name+" is not a name and a string"); block.Append(name).Append('=').Append(text).Append('\0'); }
    if(names.Count==0) block.Append('\0');
    block.Append('\0'); return Marshal.StringToHGlobalUni(block.ToString());
  }

  // PO-2: only 127.0.0.1 or ::1, and the nonce is 32 bytes as 64 lowercase hex digits.
  static TcpClient Connect(Dictionary<string,object> config,string nonce) {
    string host=Text(config,"host"); if(host!="127.0.0.1" && host!="::1") throw new Exception("the post office's address is not loopback: "+host);
    object port; if(!config.TryGetValue("port",out port) || !(port is int) || (int)port<1 || (int)port>65535) throw new Exception("the start line has no port");
    if(!Regex.IsMatch(nonce,"^[0-9a-f]{64}$")) throw new Exception("the nonce is not 32 bytes of hex");
    var client=new TcpClient(host=="::1" ? AddressFamily.InterNetworkV6 : AddressFamily.InterNetwork);
    if(!client.ConnectAsync(IPAddress.Parse(host),(int)port).Wait(10000)) { client.Close(); throw new Exception("the post office did not accept within 10 s"); }
    client.NoDelay=true; return client;
  }

  public static int Guard(Stream input) {
    IntPtr attributes=IntPtr.Zero,jobSlot=IntPtr.Zero,handleSlot=IntPtr.Zero,env=IntPtr.Zero;
    var process=new PROCESS_INFORMATION(); TcpClient client=null;
    try {
      var config=Bootstrap(input); string nonce=Text(config,"nonce");
      client=Connect(config,nonce); var stream=client.GetStream();
      Reports=new StreamWriter(stream,new UTF8Encoding(false)); Reports.AutoFlush=true;
      // Written directly, not through Report: a hello the post office didn't get ends the guardian before any CLI starts.
      string hello=Json.Serialize(new Dictionary<string,object> { {"kind","hello"}, {"nonce",nonce} }); lock(WriteGate) { Reports.Write(hello+"\n"); }
      env=EnvironmentBlock(config);
      // PO-3: the guardian holds the job and the socket, so it takes the post office's DACL before it makes the job.
      var protection=Shield(GetCurrentProcessId(),GetCurrentProcess());
      IntPtr job=CreateJobObject(IntPtr.Zero,null); Check(job!=IntPtr.Zero); lock(JobGate) { Job=job; }
      var limits=new EXTENDED_LIMIT(); limits.basic.flags=0x2000; // KILL_ON_JOB_CLOSE; never BREAKAWAY_OK or SILENT_BREAKAWAY_OK.
      Check(SetInformationJobObject(job,9,ref limits,(uint)Marshal.SizeOf(typeof(EXTENDED_LIMIT))));
      // The CLI gets the guardian's own standard handles, and inherits those alone (HANDLE_LIST), never the socket.
      var handles=new List<IntPtr>();
      foreach(int which in new int[] { -10, -11, -12 }) { IntPtr h=GetStdHandle(which); if(h!=IntPtr.Zero && h!=new IntPtr(-1) && !handles.Contains(h)) { Check(SetHandleInformation(h,1,1)); handles.Add(h); } }
      var startup=new STARTUPINFOEX(); startup.startup.cb=Marshal.SizeOf(typeof(STARTUPINFOEX)); startup.startup.flags=0x100;
      startup.startup.input=GetStdHandle(-10); startup.startup.output=GetStdHandle(-11); startup.startup.error=GetStdHandle(-12);
      IntPtr size=IntPtr.Zero; InitializeProcThreadAttributeList(IntPtr.Zero,2,0,ref size); attributes=Marshal.AllocHGlobal(size); Check(InitializeProcThreadAttributeList(attributes,2,0,ref size));
      jobSlot=Marshal.AllocHGlobal(IntPtr.Size); Marshal.WriteIntPtr(jobSlot,job);
      // PROC_THREAD_ATTRIBUTE_JOB_LIST: the job is assigned as the process is created, before any of its code runs.
      Check(UpdateProcThreadAttribute(attributes,0,new IntPtr(0x2000D),jobSlot,new IntPtr(IntPtr.Size),IntPtr.Zero,IntPtr.Zero));
      handleSlot=Marshal.AllocHGlobal(IntPtr.Size*Math.Max(handles.Count,1)); for(int i=0;i<handles.Count;i++) Marshal.WriteIntPtr(handleSlot,i*IntPtr.Size,handles[i]);
      if(handles.Count>0) Check(UpdateProcThreadAttribute(attributes,0,new IntPtr(0x20002),handleSlot,new IntPtr(IntPtr.Size*handles.Count),IntPtr.Zero,IntPtr.Zero));
      startup.attributes=attributes;
      // CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW.
      Check(CreateProcess(Text(config,"file"),new StringBuilder(Text(config,"commandLine")),IntPtr.Zero,IntPtr.Zero,handles.Count>0,0x08080404,env,Text(config,"cwd"),ref startup,out process));
      Check(ResumeThread(process.thread)!=0xFFFFFFFF); CloseHandle(process.thread); process.thread=IntPtr.Zero;
      uint self=GetCurrentProcessId();
      Report(new Dictionary<string,object> { {"kind","started"}, {"pid",process.pid}, {"creationTime",Stamp(StartTimeOf(process.pid,IntPtr.Zero))}, {"guardian",new Dictionary<string,object> { {"pid",self}, {"creationTime",Stamp(StartTimeOf(self,IntPtr.Zero))} }}, {"protection",protection} });
      return Supervise(config,process.process,stream);
    } catch(Exception error) {
      if(Reports!=null) { try { Report(new Dictionary<string,object> { {"kind","error"}, {"message",error.Message} }); } catch {} }
      if(process.process==IntPtr.Zero) Console.Error.WriteLine("Windows process containment: "+error.Message); return 1;
    } finally {
      lock(JobGate) { if(Job!=IntPtr.Zero) CloseHandle(Job); Job=IntPtr.Zero; } // KILL_ON_JOB_CLOSE ends anything left.
      if(process.thread!=IntPtr.Zero) CloseHandle(process.thread); if(process.process!=IntPtr.Zero) CloseHandle(process.process);
      if(attributes!=IntPtr.Zero) { DeleteProcThreadAttributeList(attributes); Marshal.FreeHGlobal(attributes); }
      if(jobSlot!=IntPtr.Zero) Marshal.FreeHGlobal(jobSlot); if(handleSlot!=IntPtr.Zero) Marshal.FreeHGlobal(handleSlot); if(env!=IntPtr.Zero) Marshal.FreeHGlobal(env);
      if(client!=null) client.Close();
    }
  }

  static int Reason, Listing; // Reason: 0 running, 1 close, 2 kill. Listing: 1 while a listing runs.
  static void Stop(ManualResetEvent stop,int reason) { if(reason==2) Interlocked.Exchange(ref Reason,2); else Interlocked.CompareExchange(ref Reason,reason,0); stop.Set(); }
  static void ReportExit(IntPtr root,bool killed) { uint code; Check(GetExitCodeProcess(root,out code)); var report=new Dictionary<string,object> { {"kind","exited"}, {"code",code} }; if(killed) report["killed"]=true; Report(report); }

  // "list <id>" on its own thread, one at a time, so the control thread keeps reading close, kill and a lost connection.
  static void List(string id,int delay) {
    if(Interlocked.CompareExchange(ref Listing,1,0)!=0) { Report(new Dictionary<string,object> { {"kind","list"}, {"id",id}, {"message","another listing is still running"} }); return; }
    var lister=new Thread(delegate() {
      Dictionary<string,object> reply;
      try {
        if(delay>0) Thread.Sleep(delay);
        var unverified=new List<uint>(); List<object> found;
        lock(JobGate) { found=Members(Job,unverified); }
        reply=new Dictionary<string,object> { {"kind","list"}, {"id",id}, {"processes",found}, {"unverified",unverified} };
      } catch(Exception error) { reply=new Dictionary<string,object> { {"kind","list"}, {"id",id}, {"message",error.Message} }; }
      Interlocked.Exchange(ref Listing,0);
      try { Report(reply); } catch {}
    });
    lister.IsBackground=true; lister.Start();
  }

  // PO-10: "close" gives the CLI up to the grace to exit by itself (the post office has closed its standard
  // input); "kill", any other line, and a connection that closes without "close" end the tree at once. Then the job is
  // terminated, and the tree has ended only when the job reports no active process, within 10 s.
  static int Supervise(Dictionary<string,object> config,IntPtr root,NetworkStream stream) {
    object value; int delay=config.TryGetValue("listDelayMs",out value) && value is int ? (int)value : 0;
    int grace=config.TryGetValue("exitGraceMs",out value) && value is int && (int)value>=0 ? Math.Min((int)value,10000) : 10000;
    var stop=new ManualResetEvent(false);
    var control=new Thread(delegate() {
      try {
        var reader=new StreamReader(stream,new UTF8Encoding(false)); string line;
        while((line=reader.ReadLine())!=null) {
          if(line.StartsWith("list ")) List(line.Substring(5),delay);
          else Stop(stop,line=="close" ? 1 : 2);
        }
      } catch {}
      Interlocked.CompareExchange(ref Reason,2,0); stop.Set();
    });
    control.IsBackground=true; control.Start();
    bool exited=false;
    while(!stop.WaitOne(20)) if(!exited && WaitForSingleObject(root,0)==0) { exited=true; ReportExit(root,false); }
    var clock=System.Diagnostics.Stopwatch.StartNew();
    while(!exited && Thread.VolatileRead(ref Reason)!=2 && clock.ElapsedMilliseconds<grace && WaitForSingleObject(root,20)!=0) {}
    if(!exited && WaitForSingleObject(root,0)==0) { exited=true; ReportExit(root,false); }
    lock(JobGate) { Check(TerminateJobObject(Job,1)); }
    clock.Restart(); bool empty=false;
    while(clock.ElapsedMilliseconds<10000) {
      ACCOUNTING accounting;
      lock(JobGate) { Check(QueryInformationJobObject(Job,1,out accounting,(uint)Marshal.SizeOf(typeof(ACCOUNTING)),IntPtr.Zero)); }
      if(accounting.active==0) { empty=true; break; }
      Thread.Sleep(20);
    }
    if(!empty) throw new Exception("the session job did not empty within 10 s");
    if(!exited) { WaitForSingleObject(root,10000); ReportExit(root,true); }
    Report(new Dictionary<string,object> { {"kind","closed"} });
    return 0;
  }
}
}
