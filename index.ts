/**
 * ============================================================================
 *  MCASM - Minecraft Assembly Virtual Machine
 * ============================================================================
 *
 *  Author: FonnyFofo (hbMine - WanMine)
 *  Version:  1.0.0
 *
 *  Copyright (c) 2026 FonnyFofo. All rights reserved.
 *
 *  LICENSE / USAGE TERMS:
 *  This code, its architecture, and the MCASM instruction set are the
 *  intellectual property of FonnyFofo. Any form of redistribution,
 *  reupload, repackaging, modification, public release, commercial use,
 *  or derivative work based on this code is STRICTLY PROHIBITED without
 *  prior written permission from the author.
 *
 *  You may NOT:
 *    - Redistribute this file or the compiled addon under your name
 *    - Claim authorship or co-authorship of the concept or implementation
 *    - Remove or alter this header
 *    - Upload to marketplaces, mcpedl, modrinth, or any distribution platform
 *    - Use any portion in paid products without explicit written consent
 *
 *  You MAY:
 *    - Study the code for personal learning
 *    - Use the addon privately in your own worlds
 *    - Reference the concept when giving proper credit to FonnyFofo
 *
 *  Contact: reach out to FonnyFofo (WanMine) for permission requests.
 *
 * ============================================================================
 *
 *  MCASM - Minecraft Assembly Virtual Machine
 *
 * A CPU emulator running on Minecraft Bedrock blocks.
 * Each registered block acts as an independent CPU core with:
 *  - 16 registers (R0..R15)
 *  - 256-byte stack
 *  - Bytecode program stored in dynamic properties
 *  - Synchronous execution driven by a global clock
 *  - Inter-CPU messaging via a global bus
 *
 * Usage in-game (scriptevent commands):
 *   /scriptevent mcasm:here               -> register block in sight as CPU
 *   /scriptevent mcasm:unregister <addr>  -> remove a specific CPU
 *   /scriptevent mcasm:unregister all     -> remove ALL CPUs and reset addresses
 *   /scriptevent mcasm:focus <addr>       -> select CPU for subsequent commands
 *   /scriptevent mcasm:load <src>         -> compile and load program into focused CPU
 *   /scriptevent mcasm:run                -> start global clock
 *   /scriptevent mcasm:stop               -> stop clock
 *   /scriptevent mcasm:step               -> single-step one tick
 *   /scriptevent mcasm:reset              -> reset all CPUs to PC=0 (keeps programs)
 *   /scriptevent mcasm:list               -> list all CPUs
 *   /scriptevent mcasm:help               -> show help
 *
 * Example program:
 *   /scriptevent mcasm:load MOV R0 1; MOV R1 1; L: ADD R2 R0 R1; MOV R0 R1; MOV R1 R2; OUT R0; JMP L
 *
 * Fibonacci showcase (computes fib sequence on OUT):
 *   /scriptevent mcasm:load MOV R0 1; MOV R1 1; L: OUT R0; ADD R0 R1; OUT R1; ADD R1 R0; JMP L
 */

import {
    world,
    system,
    Player
} from "@minecraft/server";
import type {
    Block,
    ScriptEventCommandMessageAfterEvent,
    Vector3
} from "@minecraft/server";

// =====================================================================
// SECTION 1: CONFIGURATION
// =====================================================================

const MCASM_CONFIG = {
    // Clock
    TICK_INTERVAL: 4,              // Global clock ticks every N game ticks (4 = 5Hz)
    OPCODES_PER_TICK: 1,           // Instructions executed per CPU per clock tick

    // CPU
    REGISTER_COUNT: 16,
    STACK_SIZE: 256,
    MAX_PROGRAM_BYTES: 2048,

    // Display
    FLOAT_TEXT_REFRESH: 2,         // Refresh action-bar display every N ticks
    DISPLAY_RADIUS: 6,             // Only display nearest CPU within this block radius

    // Bus
    BUS_QUEUE_MAX: 64,             // Max pending messages before oldest dropped
    BUS_DELIVER_PER_TICK: 4,       // Messages delivered per global tick

    // Persistence key for the CSV list of registered CPU addresses
    CPU_ADDR_LIST: "mcasm:addrs"
} as const;

// Namespace for scriptevent identifiers: /scriptevent mcasm:<cmd> <args>
const SE_NAMESPACE = "mcasm";

// =====================================================================
// SECTION 2: INSTRUCTION SET (OPCODES)
// =====================================================================

// Opcode enumeration. 1 byte per opcode, up to 255 instructions.
const enum OpCode {
    NOP = 0x00,
    // Data movement
    MOV_RR = 0x10,    // MOV Rdest, Rsrc
    MOV_RI = 0x11,    // MOV Rdest, immediate
    // Arithmetic
    ADD_RR = 0x20,    // ADD Rdest, Rsrc   (Rdest += Rsrc)
    ADD_RI = 0x21,
    SUB_RR = 0x22,
    SUB_RI = 0x23,
    MUL_RR = 0x24,
    MUL_RI = 0x25,
    DIV_RR = 0x26,
    DIV_RI = 0x27,
    MOD_RR = 0x28,
    MOD_RI = 0x29,
    NEG_R  = 0x2A,    // NEG Rdest
    // Bitwise
    AND_RR = 0x30,
    OR_RR  = 0x31,
    XOR_RR = 0x32,
    SHL_RI = 0x33,
    SHR_RI = 0x34,
    // Compare (sets flags)
    CMP_RR = 0x40,
    CMP_RI = 0x41,
    // Branch (unconditional + flag-conditional)
    JMP    = 0x50,    // JMP addr
    JZ     = 0x51,    // jump if zero flag
    JNZ    = 0x52,
    JG     = 0x53,    // jump if greater
    JL     = 0x54,
    // Stack
    PUSH_R = 0x60,
    POP_R  = 0x61,
    // Call/Return
    CALL   = 0x70,
    RET    = 0x71,
    // I/O and bus
    SEND   = 0x80,    // SEND targetAddr, Rpayload  -> send message
    RECV_R = 0x81,    // RECV Rdest  -> pop one message from inbox into register (0 if empty)
    OUT_R  = 0x82,    // OUT Rsrc  -> display value on floating text output slot
    // Control
    HALT   = 0xF0
}

// Opcode metadata: number of operand bytes that follow each opcode
// Operand size of each opcode determines PC increment.
const OPCODE_OPERAND_SIZE: Record<number, number> = {
    [OpCode.NOP]: 0,
    [OpCode.MOV_RR]: 2, [OpCode.MOV_RI]: 5,  // reg + int32
    [OpCode.ADD_RR]: 2, [OpCode.ADD_RI]: 5,
    [OpCode.SUB_RR]: 2, [OpCode.SUB_RI]: 5,
    [OpCode.MUL_RR]: 2, [OpCode.MUL_RI]: 5,
    [OpCode.DIV_RR]: 2, [OpCode.DIV_RI]: 5,
    [OpCode.MOD_RR]: 2, [OpCode.MOD_RI]: 5,
    [OpCode.NEG_R]:  1,
    [OpCode.AND_RR]: 2, [OpCode.OR_RR]: 2, [OpCode.XOR_RR]: 2,
    [OpCode.SHL_RI]: 5, [OpCode.SHR_RI]: 5,
    [OpCode.CMP_RR]: 2, [OpCode.CMP_RI]: 5,
    [OpCode.JMP]: 4, [OpCode.JZ]: 4, [OpCode.JNZ]: 4, [OpCode.JG]: 4, [OpCode.JL]: 4,
    [OpCode.PUSH_R]: 1, [OpCode.POP_R]: 1,
    [OpCode.CALL]: 4, [OpCode.RET]: 0,
    [OpCode.SEND]: 5,   // 4-byte target addr + 1-byte reg
    [OpCode.RECV_R]: 1,
    [OpCode.OUT_R]: 1,
    [OpCode.HALT]: 0
};

// =====================================================================
// SECTION 3: ASSEMBLER (source -> bytecode)
// =====================================================================

// Token types for a minimal lexer
interface Token {
    type: "mnemonic" | "reg" | "int" | "label" | "labelRef" | "sep";
    value: string;
}

// Human-readable mnemonic -> opcode resolver
// Many mnemonics are polymorphic (MOV works with reg/reg AND reg/imm).
// The assembler picks the correct opcode based on operand shape.
const MNEMONIC_MAP: Record<string, string> = {
    NOP: "NOP",
    MOV: "MOV", ADD: "ADD", SUB: "SUB", MUL: "MUL", DIV: "DIV", MOD: "MOD", NEG: "NEG",
    AND: "AND", OR: "OR", XOR: "XOR", SHL: "SHL", SHR: "SHR",
    CMP: "CMP",
    JMP: "JMP", JZ: "JZ", JNZ: "JNZ", JG: "JG", JL: "JL",
    PUSH: "PUSH", POP: "POP", CALL: "CALL", RET: "RET",
    SEND: "SEND", RECV: "RECV", OUT: "OUT",
    HALT: "HALT"
};

interface AssembledProgram {
    bytecode: number[];
    labels: Record<string, number>;
}

class AssemblyError extends Error {
    public readonly line: number;
    public constructor(message: string, line: number) {
        super(`line ${line}: ${message}`);
        this.line = line;
    }
}

function tokenizeLine(src: string): string[] {
    // Strip comments, normalize whitespace, split on space/comma
    const noComment = src.split(";")[0]!.trim();
    if (noComment.length === 0) return [];
    return noComment.split(/[\s,]+/).filter((t) => t.length > 0);
}

function parseRegister(tok: string): number {
    const m = tok.match(/^R(\d+)$/i);
    if (!m) throw new Error(`expected register (R0..R${MCASM_CONFIG.REGISTER_COUNT - 1}), got "${tok}"`);
    const n = parseInt(m[1]!, 10);
    if (n < 0 || n >= MCASM_CONFIG.REGISTER_COUNT) {
        throw new Error(`register out of range: R${n}`);
    }
    return n;
}

function parseImmediate(tok: string): number {
    // Support decimal, hex (0x...), negative
    let val: number;
    if (/^-?0x[0-9a-f]+$/i.test(tok)) {
        val = parseInt(tok, 16);
    } else if (/^-?\d+$/.test(tok)) {
        val = parseInt(tok, 10);
    } else {
        throw new Error(`expected integer, got "${tok}"`);
    }
    // Clamp to int32
    val = val | 0;
    return val;
}

// Encode int32 as 4 bytes little-endian into target array
function encodeInt32(arr: number[], val: number): void {
    const v = val | 0;
    arr.push(v & 0xFF);
    arr.push((v >>> 8) & 0xFF);
    arr.push((v >>> 16) & 0xFF);
    arr.push((v >>> 24) & 0xFF);
}

// Assemble source text into bytecode.
// Programs are semicolon-separated statements:
//   "MOV R0 5; LOOP: ADD R0 1; JMP LOOP"
// Labels: "LABEL:" at the start of a statement.
export function assemble(src: string): AssembledProgram {
    // First pass: collect labels
    const statements = src.split(";").map((s) => s.trim()).filter((s) => s.length > 0);
    const labels: Record<string, number> = {};
    const pendingFixups: Array<{ bytecodeOffset: number; label: string; line: number }> = [];

    const bytecode: number[] = [];
    let lineNum = 0;

    for (const rawStmt of statements) {
        lineNum++;
        let stmt = rawStmt;

        // Extract leading label: "LABEL: rest"
        const labelMatch = stmt.match(/^([A-Z_][A-Z0-9_]*)\s*:\s*(.*)$/i);
        if (labelMatch) {
            const labelName = labelMatch[1]!.toUpperCase();
            if (labels[labelName] !== undefined) {
                throw new AssemblyError(`duplicate label "${labelName}"`, lineNum);
            }
            labels[labelName] = bytecode.length;
            stmt = labelMatch[2]!.trim();
            if (stmt.length === 0) continue;
        }

        const tokens = tokenizeLine(stmt);
        if (tokens.length === 0) continue;

        const mnemonic = tokens[0]!.toUpperCase();

        try {
            emitInstruction(mnemonic, tokens.slice(1), bytecode, pendingFixups, lineNum);
        } catch (err) {
            if (err instanceof AssemblyError) throw err;
            throw new AssemblyError((err as Error).message, lineNum);
        }
    }

    // Second pass: resolve label references
    for (const fix of pendingFixups) {
        const target = labels[fix.label];
        if (target === undefined) {
            throw new AssemblyError(`unresolved label "${fix.label}"`, fix.line);
        }
        // Overwrite 4 bytes at bytecodeOffset with the resolved address
        bytecode[fix.bytecodeOffset]     = target & 0xFF;
        bytecode[fix.bytecodeOffset + 1] = (target >>> 8) & 0xFF;
        bytecode[fix.bytecodeOffset + 2] = (target >>> 16) & 0xFF;
        bytecode[fix.bytecodeOffset + 3] = (target >>> 24) & 0xFF;
    }

    if (bytecode.length > MCASM_CONFIG.MAX_PROGRAM_BYTES) {
        throw new AssemblyError(`program too large: ${bytecode.length} bytes (max ${MCASM_CONFIG.MAX_PROGRAM_BYTES})`, lineNum);
    }

    return { bytecode, labels };
}

// Emit a single instruction's bytes into the target bytecode array.
// Label references are recorded as pending fixups to be resolved in pass 2.
function emitInstruction(
    mnemonic: string,
    operands: string[],
    out: number[],
    pendingFixups: Array<{ bytecodeOffset: number; label: string; line: number }>,
    lineNum: number
): void {
    const isRegister = (t: string): boolean => /^R\d+$/i.test(t);
    const isLabelRef = (t: string): boolean => /^[A-Z_][A-Z0-9_]*$/i.test(t) && !isRegister(t);

    // Helper: emit an instruction expecting "Rdest, Rsrc" OR "Rdest, imm"
    const emitRegOrImm = (rrOp: OpCode, riOp: OpCode): void => {
        if (operands.length !== 2) throw new Error(`expects 2 operands`);
        const rDest = parseRegister(operands[0]!);
        if (isRegister(operands[1]!)) {
            const rSrc = parseRegister(operands[1]!);
            out.push(rrOp, rDest, rSrc);
        } else {
            const imm = parseImmediate(operands[1]!);
            out.push(riOp, rDest);
            encodeInt32(out, imm);
        }
    };

    const emitBranch = (op: OpCode): void => {
        if (operands.length !== 1) throw new Error(`expects 1 operand (address or label)`);
        out.push(op);
        if (isLabelRef(operands[0]!)) {
            pendingFixups.push({ bytecodeOffset: out.length, label: operands[0]!.toUpperCase(), line: lineNum });
            encodeInt32(out, 0);  // placeholder
        } else {
            encodeInt32(out, parseImmediate(operands[0]!));
        }
    };

    switch (mnemonic) {
        case "NOP":  out.push(OpCode.NOP); break;
        case "MOV":  emitRegOrImm(OpCode.MOV_RR, OpCode.MOV_RI); break;
        case "ADD":  emitRegOrImm(OpCode.ADD_RR, OpCode.ADD_RI); break;
        case "SUB":  emitRegOrImm(OpCode.SUB_RR, OpCode.SUB_RI); break;
        case "MUL":  emitRegOrImm(OpCode.MUL_RR, OpCode.MUL_RI); break;
        case "DIV":  emitRegOrImm(OpCode.DIV_RR, OpCode.DIV_RI); break;
        case "MOD":  emitRegOrImm(OpCode.MOD_RR, OpCode.MOD_RI); break;
        case "NEG": {
            if (operands.length !== 1) throw new Error(`expects 1 operand`);
            out.push(OpCode.NEG_R, parseRegister(operands[0]!));
            break;
        }
        case "AND": case "OR": case "XOR": {
            if (operands.length !== 2) throw new Error(`expects 2 registers`);
            const op = mnemonic === "AND" ? OpCode.AND_RR : mnemonic === "OR" ? OpCode.OR_RR : OpCode.XOR_RR;
            out.push(op, parseRegister(operands[0]!), parseRegister(operands[1]!));
            break;
        }
        case "SHL": case "SHR": {
            if (operands.length !== 2) throw new Error(`expects register, immediate`);
            out.push(mnemonic === "SHL" ? OpCode.SHL_RI : OpCode.SHR_RI, parseRegister(operands[0]!));
            encodeInt32(out, parseImmediate(operands[1]!));
            break;
        }
        case "CMP":  emitRegOrImm(OpCode.CMP_RR, OpCode.CMP_RI); break;
        case "JMP":  emitBranch(OpCode.JMP); break;
        case "JZ":   emitBranch(OpCode.JZ); break;
        case "JNZ":  emitBranch(OpCode.JNZ); break;
        case "JG":   emitBranch(OpCode.JG); break;
        case "JL":   emitBranch(OpCode.JL); break;
        case "PUSH": {
            if (operands.length !== 1) throw new Error(`expects 1 register`);
            out.push(OpCode.PUSH_R, parseRegister(operands[0]!));
            break;
        }
        case "POP": {
            if (operands.length !== 1) throw new Error(`expects 1 register`);
            out.push(OpCode.POP_R, parseRegister(operands[0]!));
            break;
        }
        case "CALL": emitBranch(OpCode.CALL); break;
        case "RET":  out.push(OpCode.RET); break;
        case "SEND": {
            if (operands.length !== 2) throw new Error(`expects target-addr, Rpayload`);
            out.push(OpCode.SEND);
            encodeInt32(out, parseImmediate(operands[0]!)); 
            out.push(parseRegister(operands[1]!));
            break;
        }
        case "RECV": {
            if (operands.length !== 1) throw new Error(`expects 1 register`);
            out.push(OpCode.RECV_R, parseRegister(operands[0]!));
            break;
        }
        case "OUT": {
            if (operands.length !== 1) throw new Error(`expects 1 register`);
            out.push(OpCode.OUT_R, parseRegister(operands[0]!));
            break;
        }
        case "HALT": out.push(OpCode.HALT); break;
        default:
            throw new Error(`unknown mnemonic "${mnemonic}"`);
    }
}

// =====================================================================
// SECTION 4: CPU STATE
// =====================================================================

interface CpuState {
    addr: number;                  // CPU address (unique, 1..N)
    blockLocation: Vector3;        // World location of the associated block
    dimensionId: string;           // Dimension of the block

    program: Uint8Array;           // Bytecode
    pc: number;                    // Program counter
    registers: Int32Array;         // Registers
    stack: Int32Array;             // Stack
    sp: number;                    // Stack pointer (points to next free slot)
    flags: { zero: boolean; greater: boolean; less: boolean };
    halted: boolean;
    trapMessage: string | null;    // Non-null if execution faulted

    inbox: number[];               // Queued incoming messages (int32 payloads)
    outputValue: number;           // Latest OUT value (for display)
}

function createCpu(addr: number, blockLocation: Vector3, dimensionId: string): CpuState {
    return {
        addr,
        blockLocation,
        dimensionId,
        program: new Uint8Array(0),
        pc: 0,
        registers: new Int32Array(MCASM_CONFIG.REGISTER_COUNT),
        stack: new Int32Array(MCASM_CONFIG.STACK_SIZE),
        sp: 0,
        flags: { zero: false, greater: false, less: false },
        halted: true,
        trapMessage: null,
        inbox: [],
        outputValue: 0
    };
}

function resetCpu(cpu: CpuState): void {
    cpu.pc = 0;
    cpu.registers.fill(0);
    cpu.stack.fill(0);
    cpu.sp = 0;
    cpu.flags = { zero: false, greater: false, less: false };
    cpu.halted = cpu.program.length === 0;
    cpu.trapMessage = null;
    cpu.inbox = [];
    cpu.outputValue = 0;
}

// =====================================================================
// SECTION 5: EXECUTOR (bytecode interpreter)
// =====================================================================

// Read a single byte from program at offset; throws if out of bounds.
function readByte(cpu: CpuState, offset: number): number {
    if (offset < 0 || offset >= cpu.program.length) {
        throw new Error(`PC out of bounds: ${offset}`);
    }
    return cpu.program[offset]!;
}

// Read int32 little-endian at offset
function readInt32(cpu: CpuState, offset: number): number {
    const b0 = readByte(cpu, offset);
    const b1 = readByte(cpu, offset + 1);
    const b2 = readByte(cpu, offset + 2);
    const b3 = readByte(cpu, offset + 3);
    // Sign-extend
    const u = (b0 | (b1 << 8) | (b2 << 16) | (b3 << 24));
    return u | 0;
}

function updateCmpFlags(cpu: CpuState, a: number, b: number): void {
    cpu.flags.zero    = a === b;
    cpu.flags.greater = a > b;
    cpu.flags.less    = a < b;
}

// Execute a single instruction. Returns false if CPU halted or trapped.
function executeOne(cpu: CpuState, bus: MessageBus): boolean {
    if (cpu.halted || cpu.trapMessage !== null) return false;
    if (cpu.program.length === 0) { cpu.halted = true; return false; }

    try {
        const op = readByte(cpu, cpu.pc);
        const operandsOffset = cpu.pc + 1;
        const operandBytes = OPCODE_OPERAND_SIZE[op];
        if (operandBytes === undefined) {
            throw new Error(`invalid opcode 0x${op.toString(16).padStart(2, "0")} at PC=${cpu.pc}`);
        }
        let pcAfter = cpu.pc + 1 + operandBytes;
        let jumped = false;

        switch (op) {
            case OpCode.NOP: break;

            case OpCode.MOV_RR: {
                const rd = readByte(cpu, operandsOffset);
                const rs = readByte(cpu, operandsOffset + 1);
                validateReg(rd); validateReg(rs);
                cpu.registers[rd] = cpu.registers[rs]!;
                break;
            }
            case OpCode.MOV_RI: {
                const rd = readByte(cpu, operandsOffset);
                const imm = readInt32(cpu, operandsOffset + 1);
                validateReg(rd);
                cpu.registers[rd] = imm;
                break;
            }

            case OpCode.ADD_RR: binOpRR(cpu, operandsOffset, (a, b) => (a + b) | 0); break;
            case OpCode.ADD_RI: binOpRI(cpu, operandsOffset, (a, b) => (a + b) | 0); break;
            case OpCode.SUB_RR: binOpRR(cpu, operandsOffset, (a, b) => (a - b) | 0); break;
            case OpCode.SUB_RI: binOpRI(cpu, operandsOffset, (a, b) => (a - b) | 0); break;
            case OpCode.MUL_RR: binOpRR(cpu, operandsOffset, (a, b) => Math.imul(a, b)); break;
            case OpCode.MUL_RI: binOpRI(cpu, operandsOffset, (a, b) => Math.imul(a, b)); break;
            case OpCode.DIV_RR: binOpRR(cpu, operandsOffset, (a, b) => { if (b === 0) throw new Error("division by zero"); return (a / b) | 0; }); break;
            case OpCode.DIV_RI: binOpRI(cpu, operandsOffset, (a, b) => { if (b === 0) throw new Error("division by zero"); return (a / b) | 0; }); break;
            case OpCode.MOD_RR: binOpRR(cpu, operandsOffset, (a, b) => { if (b === 0) throw new Error("modulo by zero"); return (a % b) | 0; }); break;
            case OpCode.MOD_RI: binOpRI(cpu, operandsOffset, (a, b) => { if (b === 0) throw new Error("modulo by zero"); return (a % b) | 0; }); break;

            case OpCode.NEG_R: {
                const r = readByte(cpu, operandsOffset); validateReg(r);
                cpu.registers[r] = (-cpu.registers[r]!) | 0;
                break;
            }

            case OpCode.AND_RR: binOpRR(cpu, operandsOffset, (a, b) => a & b); break;
            case OpCode.OR_RR:  binOpRR(cpu, operandsOffset, (a, b) => a | b); break;
            case OpCode.XOR_RR: binOpRR(cpu, operandsOffset, (a, b) => a ^ b); break;
            case OpCode.SHL_RI: binOpRI(cpu, operandsOffset, (a, b) => (a << (b & 31)) | 0); break;
            case OpCode.SHR_RI: binOpRI(cpu, operandsOffset, (a, b) => (a >> (b & 31)) | 0); break;

            case OpCode.CMP_RR: {
                const ra = readByte(cpu, operandsOffset);
                const rb = readByte(cpu, operandsOffset + 1);
                validateReg(ra); validateReg(rb);
                updateCmpFlags(cpu, cpu.registers[ra]!, cpu.registers[rb]!);
                break;
            }
            case OpCode.CMP_RI: {
                const r = readByte(cpu, operandsOffset);
                const imm = readInt32(cpu, operandsOffset + 1);
                validateReg(r);
                updateCmpFlags(cpu, cpu.registers[r]!, imm);
                break;
            }

            case OpCode.JMP: pcAfter = readInt32(cpu, operandsOffset); jumped = true; break;
            case OpCode.JZ:  if (cpu.flags.zero)    { pcAfter = readInt32(cpu, operandsOffset); jumped = true; } break;
            case OpCode.JNZ: if (!cpu.flags.zero)   { pcAfter = readInt32(cpu, operandsOffset); jumped = true; } break;
            case OpCode.JG:  if (cpu.flags.greater) { pcAfter = readInt32(cpu, operandsOffset); jumped = true; } break;
            case OpCode.JL:  if (cpu.flags.less)    { pcAfter = readInt32(cpu, operandsOffset); jumped = true; } break;

            case OpCode.PUSH_R: {
                const r = readByte(cpu, operandsOffset); validateReg(r);
                if (cpu.sp >= MCASM_CONFIG.STACK_SIZE) throw new Error("stack overflow");
                cpu.stack[cpu.sp++] = cpu.registers[r]!;
                break;
            }
            case OpCode.POP_R: {
                const r = readByte(cpu, operandsOffset); validateReg(r);
                if (cpu.sp <= 0) throw new Error("stack underflow");
                cpu.registers[r] = cpu.stack[--cpu.sp]!;
                break;
            }

            case OpCode.CALL: {
                const target = readInt32(cpu, operandsOffset);
                if (cpu.sp >= MCASM_CONFIG.STACK_SIZE) throw new Error("stack overflow on CALL");
                cpu.stack[cpu.sp++] = pcAfter;  // push return address (after the CALL instruction)
                pcAfter = target;
                jumped = true;
                break;
            }
            case OpCode.RET: {
                if (cpu.sp <= 0) throw new Error("stack underflow on RET");
                pcAfter = cpu.stack[--cpu.sp]!;
                jumped = true;
                break;
            }

            case OpCode.SEND: {
                const targetAddr = readInt32(cpu, operandsOffset);
                const r = readByte(cpu, operandsOffset + 4); validateReg(r);
                bus.enqueue(cpu.addr, targetAddr, cpu.registers[r]!);
                break;
            }
            case OpCode.RECV_R: {
                const r = readByte(cpu, operandsOffset); validateReg(r);
                cpu.registers[r] = cpu.inbox.length > 0 ? (cpu.inbox.shift()! | 0) : 0;
                // Set zero flag to let programs branch on "empty inbox"
                cpu.flags.zero = cpu.registers[r] === 0;
                break;
            }
            case OpCode.OUT_R: {
                const r = readByte(cpu, operandsOffset); validateReg(r);
                cpu.outputValue = cpu.registers[r]!;
                break;
            }

            case OpCode.HALT:
                cpu.halted = true;
                return false;

            default:
                throw new Error(`invalid opcode 0x${op.toString(16).padStart(2, "0")}`);
        }

        cpu.pc = pcAfter;
        if (!jumped && cpu.pc >= cpu.program.length) {
            cpu.halted = true;
            return false;
        }
        return true;
    } catch (err) {
        const msg = (err as Error).message;
        cpu.trapMessage = msg;
        cpu.halted = true;
        console.warn(`[MCASM trap] CPU#${cpu.addr} at PC=${cpu.pc}: ${msg}`);
        return false;
    }
}

function validateReg(r: number): void {
    if (r < 0 || r >= MCASM_CONFIG.REGISTER_COUNT) {
        throw new Error(`invalid register index ${r}`);
    }
}

function binOpRR(cpu: CpuState, operandsOffset: number, fn: (a: number, b: number) => number): void {
    const rd = readByte(cpu, operandsOffset);
    const rs = readByte(cpu, operandsOffset + 1);
    validateReg(rd); validateReg(rs);
    cpu.registers[rd] = fn(cpu.registers[rd]!, cpu.registers[rs]!) | 0;
}

function binOpRI(cpu: CpuState, operandsOffset: number, fn: (a: number, b: number) => number): void {
    const rd = readByte(cpu, operandsOffset);
    const imm = readInt32(cpu, operandsOffset + 1);
    validateReg(rd);
    cpu.registers[rd] = fn(cpu.registers[rd]!, imm) | 0;
}

// =====================================================================
// SECTION 6: MESSAGE BUS
// =====================================================================

interface BusMessage {
    from: number;
    to: number;
    payload: number;
}

class MessageBus {
    private queue: BusMessage[] = [];

    public enqueue(from: number, to: number, payload: number): void {
        if (this.queue.length >= MCASM_CONFIG.BUS_QUEUE_MAX) {
            // Drop oldest to make room (FIFO overflow policy)
            const dropped = this.queue.shift()!;
            console.warn(`[MCASM bus] queue full, dropped msg ${dropped.from}->${dropped.to} payload=${dropped.payload}`);
        }
        this.queue.push({ from, to, payload });
    }

    // Deliver up to N messages to their target CPU inboxes
    public deliver(cpus: Map<number, CpuState>, maxDeliveries: number): void {
        let delivered = 0;
        while (this.queue.length > 0 && delivered < maxDeliveries) {
            const msg = this.queue.shift()!;
            const target = cpus.get(msg.to);
            if (target) {
                target.inbox.push(msg.payload);
            }
            delivered++;
        }
    }

    public get pendingCount(): number { return this.queue.length; }
    public clear(): void { this.queue = []; }
}

// =====================================================================
// SECTION 7: PERSISTENCE (world dynamic properties)
// =====================================================================

// Save/load CPU state to world dynamic properties.
// Key format: "mcasm:cpu:<addr>" -> JSON blob with essential fields.
// Bytecode is stored as comma-separated bytes (JSON-safe).

interface PersistedCpu {
    addr: number;
    loc: { x: number; y: number; z: number };
    dim: string;
    bytecode: number[];
}

function persistCpu(cpu: CpuState): void {
    const data: PersistedCpu = {
        addr: cpu.addr,
        loc: cpu.blockLocation,
        dim: cpu.dimensionId,
        bytecode: Array.from(cpu.program)
    };
    world.setDynamicProperty(`mcasm:cpu:${cpu.addr}`, JSON.stringify(data));
}

function loadAllCpus(): CpuState[] {
    const listRaw = world.getDynamicProperty(MCASM_CONFIG.CPU_ADDR_LIST);
    if (typeof listRaw !== "string" || listRaw.length === 0) return [];
    const addrs = listRaw.split(",").map((s) => parseInt(s, 10)).filter((n) => !isNaN(n));
    const out: CpuState[] = [];
    for (const addr of addrs) {
        const blob = world.getDynamicProperty(`mcasm:cpu:${addr}`);
        if (typeof blob !== "string") continue;
        try {
            const data = JSON.parse(blob) as PersistedCpu;
            const cpu = createCpu(data.addr, data.loc, data.dim);
            cpu.program = new Uint8Array(data.bytecode);
            cpu.halted = true;
            out.push(cpu);
        } catch {
            // Corrupted entry, skip
        }
    }
    return out;
}

function saveAddressList(cpus: Map<number, CpuState>): void {
    const list = Array.from(cpus.keys()).sort((a, b) => a - b).join(",");
    world.setDynamicProperty(MCASM_CONFIG.CPU_ADDR_LIST, list);
}

function deleteCpu(addr: number): void {
    world.setDynamicProperty(`mcasm:cpu:${addr}`, undefined);
}

// =====================================================================
// SECTION 8: VM CONTROLLER (top-level)
// =====================================================================

class VmController {
    private readonly cpus: Map<number, CpuState> = new Map();
    private readonly bus: MessageBus = new MessageBus();
    private nextAddr: number = 1;
    private running: boolean = false;
    private globalTick: number = 0;
    private clockRunnerId: number | null = null;
    private displayRunnerId: number | null = null;

    // Each player has a "current CPU" they are editing (by address). Runtime-only.
    private playerFocus: Map<string, number> = new Map();

    public init(): void {
        const loaded = loadAllCpus();
        for (const cpu of loaded) {
            this.cpus.set(cpu.addr, cpu);
            if (cpu.addr >= this.nextAddr) this.nextAddr = cpu.addr + 1;
        }
        this.maybeToggleDisplayLoop();
        world.sendMessage(`\u00A7a[MCASM] Loaded ${loaded.length} CPU(s). Run "/scriptevent mcasm:help" for commands.`);
    }

    public registerBlock(player: Player, block: Block): { addr: number; reused: boolean } {
        // Prevent duplicate registration of the same physical block
        for (const c of this.cpus.values()) {
            if (c.dimensionId === block.dimension.id &&
                c.blockLocation.x === block.location.x &&
                c.blockLocation.y === block.location.y &&
                c.blockLocation.z === block.location.z) {
                this.playerFocus.set(player.id, c.addr);
                return { addr: c.addr, reused: true };
            }
        }
        const addr = this.nextAddr++;
        const cpu = createCpu(addr, { x: block.location.x, y: block.location.y, z: block.location.z }, block.dimension.id);
        this.cpus.set(addr, cpu);
        this.playerFocus.set(player.id, addr);
        persistCpu(cpu);
        saveAddressList(this.cpus);
        this.maybeToggleDisplayLoop();
        return { addr, reused: false };
    }

    public unregister(addr: number): boolean {
        const cpu = this.cpus.get(addr);
        if (!cpu) return false;
        this.cpus.delete(addr);
        for (const [pid, a] of this.playerFocus) {
            if (a === addr) this.playerFocus.delete(pid);
        }
        deleteCpu(addr);
        saveAddressList(this.cpus);
        this.maybeToggleDisplayLoop();
        return true;
    }

    public unregisterAll(): number {
        const count = this.cpus.size;
        for (const addr of this.cpus.keys()) deleteCpu(addr);
        this.cpus.clear();
        this.playerFocus.clear();
        this.bus.clear();
        saveAddressList(this.cpus);
        this.maybeToggleDisplayLoop();
        this.nextAddr = 1;
        return count;
    }

    public focusedCpu(player: Player): CpuState | null {
        const addr = this.playerFocus.get(player.id);
        if (addr === undefined) return null;
        return this.cpus.get(addr) ?? null;
    }

    public setFocus(player: Player, addr: number): boolean {
        if (!this.cpus.has(addr)) return false;
        this.playerFocus.set(player.id, addr);
        return true;
    }

    public loadProgram(cpu: CpuState, src: string): void {
        const prog = assemble(src);
        cpu.program = new Uint8Array(prog.bytecode);
        resetCpu(cpu);
        persistCpu(cpu);
    }

    public start(): void {
        if (this.running) return;
        this.running = true;
        this.clockRunnerId = system.runInterval(() => this.tick(), MCASM_CONFIG.TICK_INTERVAL);
    }

    public stop(): void {
        this.running = false;
        if (this.clockRunnerId !== null) {
            system.clearRun(this.clockRunnerId);
            this.clockRunnerId = null;
        }
    }

    public resetAll(): void {
        for (const cpu of this.cpus.values()) resetCpu(cpu);
        this.bus.clear();
        this.globalTick = 0;
    }

    public step(): void {
        this.tick();
    }

    public list(): CpuState[] {
        return Array.from(this.cpus.values()).sort((a, b) => a.addr - b.addr);
    }

    public get current(): Map<number, CpuState> { return this.cpus; }

    public get tickCount(): number { return this.globalTick; }

    // -------- internals --------

    private tick(): void {
        this.globalTick++;
        // Execute OPCODES_PER_TICK instructions per CPU, synchronously
        for (let i = 0; i < MCASM_CONFIG.OPCODES_PER_TICK; i++) {
            for (const cpu of this.cpus.values()) {
                executeOne(cpu, this.bus);
            }
        }
        this.bus.deliver(this.cpus, MCASM_CONFIG.BUS_DELIVER_PER_TICK);
    }

    private maybeToggleDisplayLoop(): void {
        const shouldRun = this.cpus.size > 0;
        if (shouldRun && this.displayRunnerId === null) {
            this.displayRunnerId = system.runInterval(
                () => this.renderAllDisplays(),
                MCASM_CONFIG.FLOAT_TEXT_REFRESH
            );
        } else if (!shouldRun && this.displayRunnerId !== null) {
            system.clearRun(this.displayRunnerId);
            this.displayRunnerId = null;
        }
    }

    private renderAllDisplays(): void {
        for (const player of world.getPlayers()) {
            const nearest = this.findNearestCpu(player);
            if (!nearest) continue;
            const header = this.running ? "\u00A7a[ON]" : "\u00A77[OFF]";
            const state = nearest.trapMessage !== null
                ? `\u00A7cTRAP: ${nearest.trapMessage}`
                : nearest.halted
                    ? "\u00A77HALT"
                    : "\u00A7eRUN";
            const regs = Array.from(nearest.registers.slice(0, 4))
                .map((v, i) => `\u00A7bR${i}:\u00A7f${v}`)
                .join(" ");
            player.onScreenDisplay.setActionBar(
                `${header} \u00A76[CPU#${nearest.addr}]\u00A7r ${state} \u00A77| PC:${nearest.pc} SP:${nearest.sp} \u00A77| ${regs} \u00A77| OUT:\u00A7e${nearest.outputValue}`
            );
        }
    }

    private findNearestCpu(player: Player): CpuState | null {
        let best: CpuState | null = null;
        const r = MCASM_CONFIG.DISPLAY_RADIUS;
        let bestDist = r * r;
        for (const cpu of this.cpus.values()) {
            if (cpu.dimensionId !== player.dimension.id) continue;
            const dx = cpu.blockLocation.x - player.location.x;
            const dy = cpu.blockLocation.y - player.location.y;
            const dz = cpu.blockLocation.z - player.location.z;
            const d2 = dx * dx + dy * dy + dz * dz;
            if (d2 < bestDist) { bestDist = d2; best = cpu; }
        }
        return best;
    }
}

const VM = new VmController();

// =====================================================================
// SECTION 9: SCRIPTEVENT COMMAND HANDLER
// =====================================================================

function handleScriptEvent(ev: ScriptEventCommandMessageAfterEvent): void {
    // ev.id is "mcasm:here", "mcasm:load", etc.
    // ev.message is the argument string after the command id
    const [ns, cmd] = ev.id.split(":");
    if (ns !== SE_NAMESPACE || !cmd) return;

    // sourceEntity is present for entity and block sources; we expect a player
    const src = ev.sourceEntity;
    if (!(src instanceof Player)) {
        // Non-player sources (block, server) only get limited commands
        dispatchServerCommand(cmd, ev.message ?? "");
        return;
    }

    dispatchCommand(src, cmd.toLowerCase(), (ev.message ?? "").trim());
}

function dispatchServerCommand(cmd: string, rest: string): void {
    // Non-player sources (command block, server console) only get global lifecycle commands.
    // Feedback is logged since these sources cannot receive chat messages.
    switch (cmd.toLowerCase()) {
        case "run":   VM.start();     console.warn("[MCASM] server: clock started"); break;
        case "stop":  VM.stop();      console.warn("[MCASM] server: clock stopped"); break;
        case "step":  VM.step();      console.warn(`[MCASM] server: stepped, tick=${VM.tickCount}`); break;
        case "reset": VM.resetAll();  console.warn("[MCASM] server: all CPUs reset"); break;
        default:      console.warn(`[MCASM] server: unknown command "${cmd}"`); break;
    }
}

function dispatchCommand(player: Player, cmd: string, rest: string): void {
    try {
        switch (cmd) {
            case "":
            case "help":
                showHelp(player);
                return;

            case "here": {
                const block = player.getBlockFromViewDirection({ maxDistance: 6 });
                if (!block) { player.sendMessage("\u00A7c[MCASM] No block in sight (max 6 blocks)."); return; }
                const { addr, reused } = VM.registerBlock(player, block.block);
                if (reused) {
                    player.sendMessage(`\u00A7e[MCASM] Block already registered as CPU#${addr} — focus set.`);
                } else {
                    player.sendMessage(`\u00A7a[MCASM] Registered CPU#${addr} at (${block.block.location.x}, ${block.block.location.y}, ${block.block.location.z})`);
                }
                return;
            }

            case "unregister":
            case "delete": {
                if (rest.toLowerCase() === "all") {
                    const count = VM.unregisterAll();
                    player.sendMessage(`\u00A7a[MCASM] Unregistered ${count} CPU(s).`);
                    return;
                }
                const addr = parseInt(rest, 10);
                if (isNaN(addr)) { player.sendMessage("\u00A7c[MCASM] Usage: /scriptevent mcasm:unregister <addr|all>"); return; }
                if (VM.unregister(addr)) {
                    player.sendMessage(`\u00A7a[MCASM] Unregistered CPU#${addr}`);
                } else {
                    player.sendMessage(`\u00A7c[MCASM] No CPU with address ${addr}`);
                }
                return;
            }

            case "focus": {
                const addr = parseInt(rest, 10);
                if (isNaN(addr)) { player.sendMessage("\u00A7c[MCASM] Usage: /scriptevent mcasm:focus <addr>"); return; }
                if (VM.setFocus(player, addr)) {
                    player.sendMessage(`\u00A7a[MCASM] Focus set to CPU#${addr}`);
                } else {
                    player.sendMessage(`\u00A7c[MCASM] No CPU with address ${addr}`);
                }
                return;
            }

            case "load": {
                const cpu = VM.focusedCpu(player);
                if (!cpu) { player.sendMessage("\u00A7c[MCASM] No focused CPU. Use 'mcasm:here' first."); return; }
                if (rest.length === 0) { player.sendMessage("\u00A7c[MCASM] Usage: /scriptevent mcasm:load <source>"); return; }
                try {
                    VM.loadProgram(cpu, rest);
                    player.sendMessage(`\u00A7a[MCASM] Loaded ${cpu.program.length} bytes into CPU#${cpu.addr}`);
                } catch (e) {
                    player.sendMessage(`\u00A7c[MCASM] Assembly error: ${(e as Error).message}`);
                }
                return;
            }

            case "run":
                VM.start();
                player.sendMessage("\u00A7a[MCASM] Clock running.");
                return;

            case "stop":
                VM.stop();
                player.sendMessage("\u00A7e[MCASM] Clock stopped.");
                return;

            case "step":
                VM.step();
                player.sendMessage(`\u00A7e[MCASM] Stepped. Global tick: ${VM.tickCount}`);
                return;

            case "reset":
                VM.resetAll();
                player.sendMessage("\u00A7a[MCASM] All CPUs reset.");
                return;

            case "list": {
                const cpus = VM.list();
                if (cpus.length === 0) { player.sendMessage("\u00A77[MCASM] No CPUs registered."); return; }
                player.sendMessage(`\u00A76[MCASM] ${cpus.length} CPU(s):`);
                for (const c of cpus) {
                    const flag = c.trapMessage !== null ? "\u00A7cTRAP" : c.halted ? "\u00A77HALT" : "\u00A7aRUN";
                    player.sendMessage(`  \u00A76#${c.addr}\u00A7r ${flag}\u00A7r @(${c.blockLocation.x},${c.blockLocation.y},${c.blockLocation.z}) PC:${c.pc} prog:${c.program.length}B`);
                }
                return;
            }

            default:
                player.sendMessage(`\u00A7c[MCASM] Unknown command "${cmd}". Run "/scriptevent mcasm:help".`);
        }
    } catch (err) {
        player.sendMessage(`\u00A7c[MCASM] Error: ${(err as Error).message}`);
    }
}

function showHelp(player: Player): void {
    const lines = [
        "\u00A76====== MCASM - Minecraft Assembly VM ======",
        "\u00A7e/scriptevent mcasm:here\u00A7r — register block in sight as CPU",
        "\u00A7e/scriptevent mcasm:unregister <addr|all>\u00A7r — remove a CPU or all",
        "\u00A7e/scriptevent mcasm:focus <addr>\u00A7r — select a CPU to edit",
        "\u00A7e/scriptevent mcasm:load <source>\u00A7r — assemble and load program",
        "\u00A7e/scriptevent mcasm:run\u00A7r — start global clock",
        "\u00A7e/scriptevent mcasm:stop\u00A7r — stop clock",
        "\u00A7e/scriptevent mcasm:step\u00A7r — single-step one tick",
        "\u00A7e/scriptevent mcasm:reset\u00A7r — reset all CPU state",
        "\u00A7e/scriptevent mcasm:list\u00A7r — list all CPUs",
        "\u00A77Opcodes: MOV ADD SUB MUL DIV MOD NEG AND OR XOR SHL SHR",
        "\u00A77         CMP JMP JZ JNZ JG JL PUSH POP CALL RET SEND RECV OUT HALT",
        "\u00A77Example: /scriptevent mcasm:load MOV R0 1; L: OUT R0; ADD R0 1; JMP L"
    ];
    for (const l of lines) player.sendMessage(l);
}

// =====================================================================
// SECTION 10: BOOTSTRAP
// =====================================================================

system.afterEvents.scriptEventReceive.subscribe(handleScriptEvent);

system.run(() => {
    VM.init();
});