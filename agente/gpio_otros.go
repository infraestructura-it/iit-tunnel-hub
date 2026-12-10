//go:build !linux

package main

import "errors"

// Fuera de Linux no hay GPIO del kernel: el control solo existe con el simulador (IIT_AGENTE_GPIO_TEST).
func abrirChipReal() (gpioChip, error) { return nil, errors.New("GPIO solo en Linux") }
func abrirI2CReal(int) (i2cBus, error) { return nil, errors.New("I2C solo en Linux") }
