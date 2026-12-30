"""Training for MaxCore's models.

The torch trainers load on first use: the training loop itself and the creative
model's trainer need neither torch nor the start-up time that comes with it.
"""
from importlib import import_module

_HOMES = {
    "TrainConfig": "config",
    "CreativeDataset": "dataset",
    "train": "trainer",
    "evaluate": "trainer",
    "generate_synthetic_samples": "synthetic",
}
__all__ = list(_HOMES)


def __getattr__(name):
    if name not in _HOMES:
        raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
    value = getattr(import_module(f"{__name__}.{_HOMES[name]}"), name)
    globals()[name] = value
    return value
