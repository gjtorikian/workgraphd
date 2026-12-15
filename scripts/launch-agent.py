#!/usr/bin/env python3
"""Render a per-user plist. Installation and launch are separate steps."""
import argparse, os, pathlib, plistlib, sys
parser=argparse.ArgumentParser()
parser.add_argument('--node',required=True)
parser.add_argument('--daemon',required=True)
parser.add_argument('--config',required=True)
parser.add_argument('--state',required=True)
parser.add_argument('--port',default='4520',type=int)
parser.add_argument('--active',action='store_true')
a=parser.parse_args()
if a.active and a.port!=4517:
    parser.error("Active cutover uses port 4517")
for value in [a.node,a.daemon,a.config,a.state]:
    if not os.path.isabs(value) or not os.path.exists(value):
        parser.error("Provide existing absolute paths")
home=str(pathlib.Path.home())
env=dict(HOME=home,WORKGRAPHD_PORT=str(a.port),WORKGRAPHD_CONFIG_DIR=a.config,
         WORKGRAPHD_STATE_DIR=a.state,PATH=':'.join([os.path.dirname(a.node),home+'/.local/bin','/opt/homebrew/bin','/usr/local/bin','/usr/bin','/bin','/usr/sbin','/sbin']))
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
