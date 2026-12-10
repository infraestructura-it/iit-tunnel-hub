//go:build linux

package main

import (
	"testing"
	"unsafe"
)

// Los tamaños deben coincidir con <linux/gpio.h> (verificados con gcc: 68, 16, 24, 272, 592, 16, 48)
func TestTamanosIoctlGPIOv2(t *testing.T) {
	casos := []struct {
		nombre string
		got    uintptr
		want   uintptr
	}{
		{"gpiochip_info", unsafe.Sizeof(v2ChipInfo{}), 68},
		{"gpio_v2_line_attribute", unsafe.Sizeof(v2Attr{}), 16},
		{"gpio_v2_line_config_attribute", unsafe.Sizeof(v2CfgAttr{}), 24},
		{"gpio_v2_line_config", unsafe.Sizeof(v2Config{}), 272},
		{"gpio_v2_line_request", unsafe.Sizeof(v2Request{}), 592},
		{"gpio_v2_line_values", unsafe.Sizeof(v2Values{}), 16},
		{"gpio_v2_line_event", unsafe.Sizeof(v2Event{}), 48},
		{"offsetof(request.config)", unsafe.Offsetof(v2Request{}.Config), 288},
		{"offsetof(request.fd)", unsafe.Offsetof(v2Request{}.Fd), 588},
	}
	for _, c := range casos {
		if c.got != c.want {
			t.Errorf("%s: %d, se esperaba %d", c.nombre, c.got, c.want)
		}
	}
	if ioctlGetLine != 0xc250b407 || ioctlSetValues != 0xc010b40f || ioctlGetValues != 0xc010b40e || ioctlChipInfo != 0x8044b401 {
		t.Errorf("números de ioctl: %x %x %x %x", ioctlGetLine, ioctlSetValues, ioctlGetValues, ioctlChipInfo)
	}
}
