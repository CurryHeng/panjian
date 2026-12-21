"""Read current configuration names while accepting existing deployments."""
import os


def setting(name, default=None, *, file_values=None):
    names = (name,)
    if name.startswith('ZHUYING_'):
        names += (name.replace('ZHUYING_', 'PANJIAN_', 1),)
    for values in (os.environ, file_values or {}):
        for key in names:
            if key in values:
                return values[key]
    return default
