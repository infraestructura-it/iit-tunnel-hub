//go:build !linux

package main

import (
	"errors"
	"os"
)

// En Windows y otros sistemas el agente no abre puertos serie (RS485 se usa desde la Raspberry).
func abrirSerie(ruta string, baud int, paridad string, datos, parada int) (*os.File, error) {
	return nil, errors.New("los puertos serie solo están soportados en Linux (Raspberry)")
}

func rutaSerieValida(ruta string) error {
	return errors.New("puertos serie no soportados en este sistema")
}

func puertosSerie() []string { return nil }
