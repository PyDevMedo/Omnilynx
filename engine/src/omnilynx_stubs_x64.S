#if !defined(__x86_64__) && !defined(_M_X64)
#error "omnilynx_stubs_x64.S supports x86_64 only"
#endif

.intel_syntax noprefix

.data
.align 8
.globl g_omnilynxStubTargets
g_omnilynxStubTargets:
    .fill 512, 8, 0

.text
.macro DEF_STUB i, j, k
.align 16
omnilynx_stub_\i\j\k:
    jmp qword ptr [rip + g_omnilynxStubTargets + (((\i * 64) + (\j * 8) + \k) * 8)]
.endm

.macro DEF_STUB_ADDR idx
    .quad omnilynx_stub_\idx
.endm

.irpc i,01234567
    .irpc j,01234567
        .irpc k,01234567
            DEF_STUB \i, \j, \k
        .endr
    .endr
.endr

.section .rdata,"dr"
.align 8
.globl g_omnilynxStubAddrs
g_omnilynxStubAddrs:
.irpc i,01234567
    .irpc j,01234567
        .irpc k,01234567
            DEF_STUB_ADDR \i\j\k
        .endr
    .endr
.endr
