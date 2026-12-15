"""No-model interactive fixture for an isolated tmux server."""
import os
import time

print(f'FIXTURE_PID={os.getpid()}', flush=True)
while True:
    try:
        command = input('fixture> ').strip()
        if command == 'confirm':
            answer = input('Allow fixture action? [y/n] ').strip()
            print('APPROVED' if answer == 'y' else 'REJECTED', flush=True)
        elif command == 'long':
            print('WORKING', flush=True)
            time.sleep(600)
        elif command == 'hello':
            print('HELLO_ACK', flush=True)
        elif command == 'status':
            print(f'FIXTURE_PID={os.getpid()} STATUS_ACK', flush=True)
        elif command == '/exit':
            break
    except KeyboardInterrupt:
        print('\nINTERRUPTED_SESSION_PRESERVED', flush=True)
    except EOFError:
        break
