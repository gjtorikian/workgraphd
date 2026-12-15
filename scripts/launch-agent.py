#!/usr/bin/env python3
"""Render a per-user plist. Installation and launch are separate steps."""
import argparse, os, pathlib, plistlib, subprocess, sys
parser=argparse.ArgumentParser()
parser.add_argument('--node',required=True)
parser.add_argument('--daemon',required=True)
parser.add_argument('--config',required=True)
parser.add_argument('--state',required=True)
parser.add_argument('--port',default='4520',type=int)
parser.add_argument('--active',action='store_true')
parser.add_argument('--dotnet-root',help='Absolute path to a .NET SDK installation for Workgraph checks')
parser.add_argument('--rustup-bin', help='Absolute directory with the rustup, cargo and rustc proxies')
a=parser.parse_args()
if a.active and a.port!=4517:
    parser.error("Active cutover uses port 4517")
for value in [a.node,a.daemon,a.config,a.state]:
    if not os.path.isabs(value) or not os.path.exists(value):
        parser.error("Provide existing absolute paths")
home=str(pathlib.Path.home())
env=dict(HOME=home,WORKGRAPHD_PORT=str(a.port),WORKGRAPHD_CONFIG_DIR=a.config,
         WORKGRAPHD_STATE_DIR=a.state,PATH=':'.join([os.path.dirname(a.node),home+'/.local/bin','/opt/homebrew/bin','/usr/local/bin','/usr/bin','/bin','/usr/sbin','/sbin']))
if a.dotnet_root is not None:
    if not os.path.isabs(a.dotnet_root) or os.pathsep in a.dotnet_root:
        parser.error('--dotnet-root requires one absolute SDK directory')
    root = os.path.normpath(a.dotnet_root)
    # DOTNET_ROOT guides app hosts. The shell selects the CLI using PATH.
    # Keep the service independent of interactive shell and version-manager setup.
    env['DOTNET_ROOT'] = root
    env['PATH'] = root + os.pathsep + env['PATH']
    try:
        probe = subprocess.run([os.path.join(root, 'dotnet'), '--list-sdks'],
                               cwd=home, env=env, stdin=subprocess.DEVNULL,
                               capture_output=True, timeout=10)
    except (OSError, subprocess.TimeoutExpired):
        parser.error('Cannot run dotnet --list-sdks under --dotnet-root')
    if probe.returncode or not probe.stdout.strip():
        parser.error('No usable .NET SDK under --dotnet-root. Check dotnet --list-sdks')
if a.rustup_bin is not None:
    if not os.path.isabs(a.rustup_bin) or os.pathsep in a.rustup_bin:
        parser.error('--rustup-bin requires one absolute directory')
    root = os.path.normpath(a.rustup_bin)
    if not all(os.path.isfile(os.path.join(root, name)) and
               os.access(os.path.join(root, name), os.X_OK)
               for name in ('rustup', 'cargo', 'rustc')):
        parser.error('Expected rustup, cargo and rustc executables under --rustup-bin')
    # A version probe through cargo in a project can download a toolchain.
    # Leave that to the check inside the chosen project.
    env['PATH'] = root + os.pathsep + env['PATH']
for key in ['PI_CODING_AGENT_DIR','WORKGRAPH_STORE','XDG_CONFIG_HOME','XDG_STATE_HOME']:
    if os.getenv(key):
        env[key]=os.environ[key]
# Both modes serve interactive requests from Rex. A Background job puts
# the API and all its workers under macOS's background resource limits.
plistlib.dump(dict(Label='com.workgraph.workgraphd',
                  ProgramArguments=[a.node,a.daemon,'serve','--active' if a.active else '--observer'],
                  WorkingDirectory=a.config,EnvironmentVariables=env,RunAtLoad=True,
                  KeepAlive={'SuccessfulExit':False},ThrottleInterval=30,ExitTimeOut=35,
                  StandardOutPath=a.state+'/service.log',StandardErrorPath=a.state+'/service.err',
                  ProcessType='Standard',Umask=0o077),sys.stdout.buffer)
