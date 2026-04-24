# 🖥️ MCASM - Minecraft Assembly Virtual Machine

[![Version](https://img.shields.io/badge/version-1.0.0-blue.svg)]()
[![Platform](https://img.shields.io/badge/platform-Minecraft%20Bedrock-green.svg)]()
[![Language](https://img.shields.io/badge/language-TypeScript-blue.svg)]()

**MCASM** is a high-performance, custom 32-bit register-based virtual machine and assembly environment built entirely within Minecraft Bedrock Edition via the Scripting API.

It allows you to transform any world block into a programmable CPU node. Instead of complex redstone wiring, MCASM provides a text-based Instruction Set Architecture (ISA) that executes logic in real-time, enabling everything from simple math to distributed computing clusters and networked logic gates.

---

## 📖 Table of Contents
- [Overview](#-overview)
- [Architecture Details](#-architecture-details)
- [Installation](#-installation)
- [Command Reference](#-command-reference)
- [Programming Examples](#-programming-examples)
- [Instruction Set (ISA)](#-instruction-set-isa)
- [License & Terms](#-license--terms)

---

## 🔍 Overview

"Turn any block into a computer you can program. MCASM lets you point at a block, register it as a 'CPU', and write a small program that the block will actually run. Your programs can count numbers, do math, and even send messages from one block to another — so multiple blocks can work together, like little computers networked inside your Minecraft world."

---

## 🧠 Architecture Details

MCASM implements a full **Von Neumann architecture** simulation:
* **Register-Based**: 16 general-purpose 32-bit registers (`R0` through `R15`).
* **Two-Pass Assembler**: Automatically resolves labels and immediate values from your text input.
* **Global Message Bus**: A FIFO-based communication layer for inter-CPU networking (`SEND`/`RECV`).
* **Trap-Safe Execution**: Built-in protection against division by zero, stack overflow/underflow, and invalid memory access.
* **Persistent State**: CPU state and bytecode are stored via `dynamicProperties`, ensuring programs survive world reloads.
* **Real-time Debugging**: In-world HUD streamed to the Action Bar at 10Hz, showing Program Counter (PC), Registers, and I/O.

---

## 🛠️ Installation

1. Create a new Minecraft Bedrock Behavior Pack.
2. Ensure the `@minecraft/server` module is enabled in your `manifest.json`.
3. Drop the `index.ts`  compiled `.js` version into your `scripts` folder.
4. In-game, use the commands below to start building your computer.

---

## ⌨️ Command Reference

All interactions are handled via `/scriptevent mcasm:<command>`:

| Command | Usage | Description |
| :--- | :--- | :--- |
| `here` | `... mcasm:here` | Registers the block you are looking at as a new CPU. |
| `focus` | `... mcasm:focus <ID>` | Selects a specific CPU (by ID) for programming. |
| `load` | `... mcasm:load <SRC>` | Assembles and loads source code into the focused CPU. |
| `run` | `... mcasm:run` | Starts the global execution clock for all CPUs. |
| `stop` | `... mcasm:stop` | Pauses the global clock. |
| `reset` | `... mcasm:reset` | Wipes registers and resets PC to 0 for all CPUs. |
| `list` | `... mcasm:list` | Displays all registered CPUs and their coordinates. |
| `unregister` | `... mcasm:unregister all` | Deletes all CPU nodes from the world. |

---

## 📊 Programming Examples

### 1. Fibonacci Sequence (Single CPU)
Computes the sequence and outputs to the Action Bar.
```asm
MOV R0, 0; 
MOV R1, 1; 
LOOP: 
  OUT R0; 
  ADD R2, R0, R1; 
  MOV R0, R1; 
  MOV R1, R2; 
  JMP LOOP
